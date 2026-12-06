import { isWindowSlashCommand } from '@/../shared/windowSlashCommands';
import '@/styles/chatContentDirection.css';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useLayoutEffect,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { isScopedPeer, isSharedTaskPeer } from '@cindy/device-link';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { useNavigate } from 'react-router-dom';
import { buildLocalSkillPathRoute } from '@/features/skillhub/lib/localRoutes';
import { Folder, MessageSquarePlus, TriangleAlert, X } from 'lucide-react';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import { CINDY_MAKE_ENABLED } from '@cindy/maker-shared/cindy-make-feature';
import { requiresFullAccessConfirmation } from '@cindy/maker-shared/permission-mode';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { isAnnotationBurnInError } from '@/lib/annotationBurnIn';
import { AttachmentRejectionStrip, ThumbnailStrip } from './ComposerAttachments';
import { ComposerCard, COMPOSER_CONTENT_CLASS } from './ComposerCard';
import { ComposerFolderTransfers, useComposerFolderTransfers } from './ComposerFolderTransfers';
import type { PendingFolder } from '@/hooks/useAttachments';
import { FullAccessConfirmContent } from './FullAccessConfirmContent';
import { useEditor, EditorContent } from '@tiptap/react';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import History from '@tiptap/extension-history';
import Placeholder from '@tiptap/extension-placeholder';
import HardBreak from '@tiptap/extension-hard-break';
import type { Editor, JSONContent } from '@tiptap/core';
import { createComposerInputLatencyProbe } from '@/lib/composerInputLatencyProbe';
import { CjkPunctDecoration } from './CjkPunctDecoration';
import { ComposerListIndentDecoration } from './ComposerListIndentDecoration';
import {
  ComposerBulletList,
  ComposerListItem,
  ComposerOrderedList,
  handleStructuredListBackspace,
  handleComposerListEnter,
  handleComposerListTab,
  hasTrailingPlainListParagraph,
  isTopLevelBlockSelection,
  isTrailingEmptyTopLevelParagraph,
  promoteTrailingPlainListParagraph,
} from './ComposerListNodes';
import { WindowsSelectionReplacement } from './WindowsSelectionReplacement';
import { ComposerLineEdgeKeymap } from './ComposerLineEdgeKeymap';
import {
  ComposerVimExtension,
  handleComposerVimKeyDown,
  resetComposerVimToInsert,
  setComposerVimEnabled,
  type ComposerVimSnapshot,
} from './composerVim';
import { Badge } from '@/components/ui/badge';
import { isVimHintsActive, useVimModeEnabled } from '@/lib/vimModePreference';
import { scrollMainPane } from '@/lib/vimiumHints';
import { useVoiceProcessingIndicator } from '../../voice-input/useVoiceProcessingIndicator';
import { EmptyDocSelectionGuard } from './EmptyDocSelectionGuard';
import { restoreComposerDocument } from './restoreComposerDocument';
import {
  hasFocusMovedToInteractiveElement,
  useComposerSendFocusRestore,
} from './useComposerSendFocusRestore';
import {
  setVoiceInputDraftDecoration,
  VoiceInputDraftDecoration,
  type VoiceInputCaretState,
} from './VoiceInputDraftDecoration';
import { MentionDragCaretDecoration, setMentionDragCaret } from './MentionDragCaretDecoration';
import {
  applyGhostCommandBackspace,
  GhostCommandDecoration,
  ghostQualifierDisplay,
  setGhostCommandRoster,
  type GhostSourceLabels,
} from './GhostCommandDecoration';
import {
  commandPaletteReplacementNames,
  replaceSlashCommandRunWithText,
  resolveSlashCommandRunEnd,
  setSlashCommandRoster,
  selectedWindowSlashCommand,
  selectWindowSlashCommand,
  SlashCommandDecoration,
} from './SlashCommandDecoration';
import { detectTrigger, type TriggerState } from './composerTrigger';
import {
  getDirectoryDrilldownReplacement,
  mentionNeedsTrailingSeparator,
  resolveAtResourceCompletionRange,
} from './composerAtCompletionRange';

const NONE_TRIGGER: TriggerState = { kind: 'none' };

import { cn } from '@/lib/utils';
import { clearComposerTypingActivity, markComposerTypingActivity } from '@/lib/composerTypingActivity';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { buildModelWindowRecoveryToast } from './modelWindowErrorToast';
import { Tip } from '@/components/ui/tooltip';
import type {
  AttachedFile,
  ComposerBotMention,
  MentionedResource,
} from '@/lib/fileTypes';
import {
  commentPreviewTag,
  formatBrowserCommentsForSend,
  removeBrowserCommentAndRepairChains,
  type BrowserCommentDraftItem,
} from '@/lib/browserComments';
import { isGlobalDropIntercepted } from '@/lib/globalDropIntercept';
import {
  classifyUnclassifiedDroppedItems,
  getDroppedFileItems,
  type DroppedFileItems,
} from '@/lib/fileDrop';
import {
  getDraft as getComposerDraft,
  getOrCreateRemoteOptimisticTransitionCheckpoint,
  removeRemoteOptimisticDraftFragment,
  type RemoteOptimisticTransitionCheckpoint,
  type BuiltInSkillDraftIntent,
  saveDraft as saveComposerDraft,
  saveComposerTextAfterAsyncTransition,
  clearDraft as clearComposerDraft,
  restoreRemoteOptimisticDraft,
  subscribeDraft as subscribeComposerDraft,
  registerDraftFlush,
  tiptapDocHasContent,
} from '@/lib/composerDraftStore';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  insertPromptIntoEditor,
  peekComposerSubmitRequest,
  subscribeComposerSubmitRequest,
  subscribePromptInsert,
  subscribeSessionLinkInsert,
  takeComposerSubmitRequest,
} from '@/lib/composerActionsBus';
import { resolveComposerModelSelection } from './composerModelSelection';
import { subscribeDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { PluginUiComposerActionScope, PluginUiComposerActionStatus, PluginUiSlot, usePluginUiComposerCandidates } from '@/cindy-brain/PluginUiContributions';
import { usePluginUiRegions } from '@/cindy-brain/pluginUiVisibility';
import { PluginUiCompletionBridge, type PluginUiCompletionResult, type PluginUiCompletionRequest } from '@/cindy-brain/PluginUiCompletionBridge';
import { registerPluginUiDraftEditor } from '@/cindy-brain/pluginUiContext';
import type { SessionRuntimeProfileProjection, SessionRuntimePendingProjection } from '@/lib/ccAgent.types';
import {
  ModelSelector,
  resolveRemoteModelListStatus,
  resolveModelSelectorAgentIdentity,
  type EffortChangeOptions,
  type ModelMemoryAccessors,
  type ProvidersNavigationTarget,
  type RemoteAgentSelectorOptions,
  type UnifiedSelectionAgentDevice,
} from './ModelSelector';
import type { PluginModelsPickerProps } from './PluginModelsSection';
import {
  usePluginEngineChoiceLabel,
  type PluginEnginePendingSelection,
  type PluginEngineSessionPickerProps,
  type PluginEnginesPickerProps,
} from './PluginEnginesSection';
import { PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES, findPluginEngineForDisplay, isSamePluginEngineChoice } from '@/lib/pluginEngineSelection';
import type { ModelGroupsPickerProps } from './ModelGroupsPickerSection';
import {
  enqueueEffortChange,
  getEffortChangeCoordinator,
  isSessionScopeCurrent,
} from './effortChangeQueue';
import {
  applyVoiceResultToSerializedText,
  armDetachedVoiceDraftPersist,
  editorOwnsSourceDraft,
  mergeDetachedVoiceTextIntoDocument,
  resolveSourceOwnedComposerExtras,
  voiceLocksCurrentComposer,
} from './composerSendOwnership';
import { captureComposerSendSnapshot, isComposerSendSnapshotCurrent } from './composerSendSnapshot';
import { useRemoteSessionConnection } from '@/features/cc-agent/hooks/useRemoteSessionConnection';

import {
  isAgentSwitchEchoConfigConsistent,
  isAgentSwitchResponseFresh,
  resolveAgentSwitchAckAction,
} from './agentSwitchConfirmation';
import {
  beginAgentSwitchOperation,
  getAgentSwitchWriteSeq,
  hasPendingAgentSendDispatch,
  hasPendingAgentSwitchOperation,
  nextAgentSwitchWriteSeq,
  reserveAgentSwitchExclusive,
  subscribeAgentSwitchPending,
  tryBeginAgentSendDispatch,
} from '@/lib/agentSwitchCoordinator';
import {
  followedAccountSourceProvider,
  isSelectedSourceDisconnected,
  withFollowedAccountSource,
  resolveEffort,
  resolveRequestedEffort,
  resolveRemoteSwitchEffort,
  composeAtomicModelSelection,
  resolveIntentReselectEffort,
  resolveProviderSwitchEffort,
} from './sourceSwitch';
import { useSessionSubscriptionAccount } from './SessionSubscriptionAccount';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { PermissionSelector } from './PermissionSelector';
import { PluginWriteAccessRecovery } from './PluginWriteAccessRecovery';
import { ExtraDirsButton, type CollaborationMenuConfig } from './ExtraDirsButton';
import {
  focusComposerEndNextFrame,
  placeGhostAtComposerStart,
} from './ghostComposerPlacement';
import { NewGoalDialog } from './NewGoalDialog';
import { PlanModeIndicator } from './PlanModeIndicator';
import {
  addPlanModeComposerCommand,
  consumePlanModeComposerCommand,
  isPlanModeComposerCommandText,
  planModeComposerDraftText,
  shouldPreservePlanModeComposerDraft,
} from './planModeComposerCommand';
import { SendButton } from './SendButton';
import { FolderPickerPopover, addRecentFolder, type FolderPickerOption } from './FolderPickerPopover';
import { SlashCommandPalette } from './SlashCommandPalette';
import {
  expandGhostCommand,
  findGhostByCommand,
  formatGhostCommandToken,
  parseGhostCommandToken,
} from '@/cindy-brain/ghostCommand';
import { findInstalledGhostByInstanceId, installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { filterGhostsForWorkdir, useWorkdirDisabledGhostIds } from '@/cindy-brain/ghostWorkdirFilter';
import { pluginSuggestionComposerText } from '@/features/cc-agent/pluginHomeSuggestions';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { useRemoteComposerGhosts } from '@/cindy-brain/useRemoteComposerGhosts';
import { projectGhostComposerEntries, type GhostCommandSource } from '../../../shared/ghostComposer';
import {
  attachGhostMediaToSession,
  getGhostMediaHandoverFromDataTransfer,
} from '@/cindy-brain/ghostMediaHandover';
import { AtMentionPanel, type AtPanelState } from './AtMentionPanel';
import { MentionChipNode, type MentionChipAttrs } from './MentionChipNode';
import { ComposerQuoteNode } from './ComposerQuoteNode';
import {
  composerHistoryEntryToDocument,
  type ComposerHistoryEntry,
} from '@/lib/composerQuoteDocument';
import { deriveStableComposerHistory } from './composerHistoryProjection';
import type { PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import {
  pastedSessionChipAttrs,
  resolveSerializedSessionMessageReferencesForSend,
  resolveSessionMessageReferencesForSend,
  resolveSessionChipTitles,
  sanitizeSessionChipTitle,
} from './sessionLinkPaste';
import {
  isLongPasteText,
  countPasteLines,
  htmlCarriesOwnChipMarkup,
  LONG_PASTE_MAX_CHARS,
  segmentPastedContent,
  pastedProjectChipAttrs,
} from './pastePipeline';
import { upgradePastedPathsToChips, type PendingPathRange } from './pathPaste';
import {
  composerDocIsEmpty,
  isSmartComposerDraftMultiline,
} from './composerDocState';
import { canUseLocalAttachmentPicker } from './localAttachmentPicker';
import {
  isComposerBlankPointerTarget,
  resolveComposerBlankFocusIntent,
} from './composerBlankPointerFocus';
import {
  applyPastedTextChipEdit,
  PastedTextChipNode,
  type PastedTextChipAttrs,
} from './PastedTextChipNode';
import { QuickStartPillMark } from './QuickStartPillMark';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import {
  DOMParser as ProseMirrorDOMParser,
  Fragment,
  Slice,
  type Node as ProseMirrorNode,
  type Schema,
} from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import * as sessionService from '@/lib/sessionService';
import { classifyCindyMakeCommand, tryStartCindyMakeCommand } from '@/lib/cindyMakeCommand';
import {
  CindyMakePreflightDialog,
  type CindyMakePreflightProps,
} from '@/components/cindy-make/CindyMakePreflightDialog';
import { getModelById, getModelsForVendor } from '@/lib/modelDefinitions';
import {
  addPluginSkillSetupCommands,
  beginSlashCommandRosterLoad,
  buddySkillLabel,
  EMPTY_SLASH_COMMANDS,
  failSlashCommandRosterLoad,
  filterSlashCommands,
  firstAvailableSlashCommandIndex,
  hasAvailableSlashCommand,
  hasUnavailableProjectSkillPreview,
  isSlashCommandUnavailable,
  isSlashCommandRosterReady,
  loadAllCommands,
  nextAvailableSlashCommandIndex,
  PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
  pluginSkillSetupName,
  rewriteBuiltInSkillDraftForSend,
  leadingSlashInvocation,
  rebaseInlineRangesAfterSlashCommandRewrite,
  type PluginSkillSetupPaletteEntry,
  type SlashCommandBuddy,
  type SlashCommandRosterState,
  type UnifiedCommand,
} from '@/lib/slashCommands';
import type { PiPackageCommandRuntimeStatus } from '@/../shared/piPackages';
import {
  AT_MENTION_EMPTY_WORKSPACE_SCAN_CAP,
  getAtDirectoryCompletionQuery,
  mergeAtResourceItems,
  scanAtResources,
  type AtResourceItem,
} from '@/lib/atResourceService';
import {
  buildComposerSuggestionEntries,
  firstEnabledSuggestionIndex,
  isComposerSuggestionEntryDisabled,
  nextEnabledSuggestionIndex,
  resolveComposerAtActivation,
  resolveComposerSuggestionKey,
  type ComposerPluginSuggestion,
  type ComposerSuggestionAction,
  type ComposerSuggestionEntry,
} from '@/lib/composerSuggestion';
import { canStartComposerScreenshot, registerComposerTarget, startComposerScreenshot } from '@/features/region-screenshot/composerScreenshot';
import {
  addRecentWritableDir,
  countUserExtraDirs,
  MAX_EXTRA_DIRS,
  pickAndAddExtraDir,
} from './extraDirsActions';
import { AddDirectoryPanel } from './AddDirectoryPanel';
import { applyListBackspace } from '@/lib/composerListContinuation';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { getAppShortcutCombos } from '@/lib/appShortcutStore';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { getNextPermissionMode } from '@/lib/permissionModeCycle';
import { matchesKeyboardEvent } from '../../../shared/appShortcuts';
import {
  getComposerModifierShortcutLabel,
  getComposerSendShortcutPreference,
  getComposerSendShortcutLabel,
  hasComposerModifier,
  resolveComposerEnterIntent,
  useComposerSendShortcutPreference,
} from '@/hooks/useComposerSendShortcutPreference';
import {
  getComposerFollowUpBehavior,
  useComposerFollowUpPreference,
} from '@/hooks/useComposerFollowUpPreference';
import { SendDeliveryTip } from './SendDeliveryTip';
import { usePromptRecommendationPreference } from '@/hooks/usePromptRecommendationPreference';
import { usePromptRecommendationPrediction } from '@/hooks/usePromptRecommendationPrediction';
import { predictPromptUntilDisabled } from '@/lib/predictPromptUntilDisabled';
import { promptRecommendationAgentKind } from '@/lib/promptRecommendationAgentKind';
import {
  dismissPromptRecommendation,
  usePromptRecommendation,
} from '@/lib/promptRecommendationStore';
import { createLogger } from '@/lib/logger';
import { subscribeWorkLouderCodexAction } from '@/lib/workLouderCodexActions';
import { createComposerDraftSaveScheduler } from '@/lib/composerDraftSaveScheduler';
import {
  composerRenderSnapshot,
  shouldRefreshComposerRender,
  type ComposerRenderSnapshot,
} from './composerRenderGate';
import {
  isComposerReadyForPromptRecommendation,
  shouldShowComposerPromptRecommendation,
} from './composerPromptRecommendation';
import { createComposerFrameScheduler } from './composerFrameScheduler';
import {
  serializeEditorContent,
  serializeEditorSlice,
  type SerializedComposerContent,
} from './composerContentSerialization';
import {
  composerDocumentContainsList,
  normalizeComposerDocumentJSON,
  plainTextToComposerDocument,
} from '@/lib/composerListDocument';
import { useAgentCapabilities, type AgentKind } from '@/hooks/useAgentCapabilities';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { useConnectedSource } from '@/hooks/useConnectedSource';
import { useProviders } from '@/hooks/useProviders';
import { useSshCodexProviders } from '@/hooks/useSshCodexProviders';
import { mergeSshCodexCatalog, type SshCodexCatalog } from '@/lib/sshCodexCatalog';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { chatEligibleSourcesForModel, effectiveSourceIdForModel } from '@cindy/model-providers';
import { resolveDraftEffectiveProviderId } from '@/lib/draftModelCalibration';
import { resolveTaskModelSwitchDraftWrite } from '@/lib/taskModelSwitchDraft';
import { isModelEnabled } from '@/state/modelVisibilityPrefs';
import {
  deriveModelsFromProviders,
  filterChatBridgedCodexProviders,
  resolveFastSupported,
  resolveProviderModelContextWindow,
  resolveProviderModelEfforts,
} from '@/lib/providerModels';
import {
  clearProviderModelEffort,
  clearProviderModelFast, clearProviderModelThinking, editProviderModelMemoryBatch,
  getProviderModelEffort,
  setProviderModelChoice,
  setProviderModelEffort,
  getProviderModelFast,
  setProviderModelFast,
  getProviderModelThinking,
  setProviderModelThinking,
  useProviderModelMemoryVersion,
} from '@/state/providerModelMemory';
import {
  agentDeviceModelMemoryAccessors,
  useAgentDeviceModelMemoryVersion,
} from '@/state/agentDeviceModelMemory';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { controlledTaskAgentLocationReadable } from '@/lib/controlledTaskAgentLocation';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import {
  setSessionFavoriteAnchor as setSessionFavoriteAnchorMemory,
  useSessionFavoriteAnchor,
  type SessionFavoriteAnchor,
} from '@/state/favoriteAnchorMemory';
import {
  getDraft,
  patchVendorPrefs,
  patchVendorPrefsFromTaskModelSwitch,
  patchVendorPrefsPreservingModelChoice,
  setEffortForModel,
  setFastModeForModel,
} from '@/state/newMakerDraft';
import type { MessageDeliveryMode, QueuedMessage } from '@/lib/makerChatStore';
import {
  builtinAgentSwitchIntent,
  isSameEngineNonPiModelIntent,
  isRemoteOptimisticComposerTransitionActive,
  isRemoteOptimisticDataOwnerBoundaryError,
  isRemoteOptimisticSessionPurgedError,
  makerChatStore,
  pluginEngineAgentSwitchIntent,
} from '@/lib/makerChatStore';
// 切模型前的上下文容量预检(大窗口 → 小窗口护栏), 纯函数与 main 共用。
import {
  assessModelSwitchContext,
  MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  shouldBlockLegacyRemotePiModelWindowSwitch,
} from '../../../shared/modelSwitchAssessment';
import type { RecordingSamplesRef } from '@/voice-input/ComposerRecordingBars';
import { VoiceInputButton, VOICE_INPUT_LONG_PRESS_MS } from '@/voice-input/VoiceInputButton';
import { useVoiceMicrophonePermissionPrompt } from '@/voice-input/useVoiceMicrophonePermissionPrompt';
import { useVoiceInput } from '@/voice-input/useVoiceInput';
import { retainDictationInputContext } from '@/voice-input/retainDictationInputContext';
import { hasOpenLightboxLayer } from '@/lib/lightboxLayer';
import { useVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { VoiceInputStatusNotice } from '@/voice-input/VoiceInputStatusNotice';
import type { VoiceInputState } from '@cindy/voice-input-core';
import {
  playVoiceInputEndCue,
  playVoiceInputStartCue,
} from '@/voice-input/startCue';
import {
  formatVoiceInputShortcut,
  isVoiceInputShortcutMatch,
  isVoiceInputShortcutRelease,
  type VoiceInputShortcut,
} from '@/voice-input/shortcut';
import { VoiceInputPointerHintLayer } from '@/voice-input/VoiceInputPointerHintLayer';
import {
  createComposerLongPressVoiceGesture,
  isComposerLongPressVoiceReady,
  type ComposerLongPressVoiceGesture,
} from '@/voice-input/composerLongPressGesture';
import { COMPOSER_ATTACHMENT_MIME, composerAttachmentDropError, isComposerAttachmentDrag } from '@/lib/composerDrop';
import { COMPOSER_MENTION_MIME, decodeComposerMentionPayload } from '@/lib/composerMentionDrag';
import { createWorkLouderCodexVoiceGesture } from '@/lib/workLouderCodexVoiceGesture';
import { appendMentionChip } from './mentionChipInsertion';
// device-link 远程会话:设置变更不落本地 DB(会 404),改写远程内存层 + 运行时隧道。
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { readSessionProviderGroup } from '@/features/provider-group/sessionProviderGroup';
import { providersSettingsPath } from '@/features/provider-share/providerShareNavigation';
import { makerApiFor, makerApiForDevice, makerApiForSticky, subscribeRemoteCredentialSwitchOutcome } from '@/lib/makerTransport';
import { SESSION_LINK_DROP_MIME } from '@/lib/sessionLinkDrop';

const log = createLogger('ChatInput');
// perf-baseline(与 MessageStream / sidebar 的 perf/session-switch 探针同通道):
// chat-input:commit 量化每次会话切换时 ChatInput 子树(Lexical 初始化 + 草稿恢复
// + 工具栏)的首次 commit 主线程占用;<30ms 不打,避免噪音。
const perfLog = createLogger('perf/session-switch');
const composerPerfLog = createLogger('perf/composer-input');

const VOICE_INPUT_SHORTCUT_DEDUPE_MS = 250;
const ComposerHardBreak = HardBreak.extend({
  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      'Alt-Enter': () => this.editor.commands.setHardBreak(),
    };
  },
});

// 工具行宽度自适应阈值（input card 像素宽）。低于阈值时自动收紧工具行，避免窄宽
// 下换行 / 文字溢出，与 doc rail / orca 的显式 compactToolbar / denseToolbar 取 OR。
// 两档：先 dense（控件字号 / 图标压一档），更窄再 compact
// （左侧 permission 可 truncate 成 "完..."、右侧 shrink-0 防换行）。数值按主会话工具行
// 自然宽度（permission + model + voice + send 等）估，实测可微调。
const TOOLBAR_DENSE_MAX_WIDTH = 520;
const TOOLBAR_COMPACT_MAX_WIDTH = 448;
const TOOLBAR_NARROW_MAX_WIDTH = 600;
const TOOLBAR_ULTRA_COMPACT_MAX_WIDTH = 420;
const TOOLBAR_TIGHT_MAX_WIDTH = 320;

type ToolbarWidthMode = 'unmeasured' | 'wide' | 'narrow' | 'dense' | 'compact' | 'ultra' | 'tight';

function resolveToolbarWidthMode(width: number): ToolbarWidthMode {
  if (width < TOOLBAR_TIGHT_MAX_WIDTH) return 'tight';
  if (width < TOOLBAR_ULTRA_COMPACT_MAX_WIDTH) return 'ultra';
  if (width < TOOLBAR_COMPACT_MAX_WIDTH) return 'compact';
  if (width < TOOLBAR_DENSE_MAX_WIDTH) return 'dense';
  if (width < TOOLBAR_NARROW_MAX_WIDTH) return 'narrow';
  return 'wide';
}

function isVoiceInputIdleLike(state: VoiceInputState): boolean {
  return state === 'idle' || state === 'done' || state === 'error';
}

/**
 * 在已建任务里替用户「点中选择器里的一行」：同引擎与跨引擎(含它的确认)都走选择器原有链路。
 * 返回 = 这次选择真的落到任务上了没有(取消确认、被挡下或失败都为 false)。
 */
export type SessionModelPick = (pick: {
  agent: AgentKind;
  providerId: string;
  modelId: string;
  /** 同时换到这一档推理强度(模型组的模式指定了时)；省略 = 按选择器原有规则。 */
  effort?: Effort;
  /** 同时设置 Fast 模式(合并供应商路由或路由指定了时)。 */
  fastMode?: boolean | 'ultrafast';
  /** 跨运行位置切换目标(null = 本机，string = 另一台电脑或分享来源；省略 = 保持当前运行位置)。 */
  agentDeviceId?: string | null;
}) => Promise<boolean>;

interface ChatInputProps {
  /** 已建任务：ChatInput 把「按选择器的方式换到这个模型」放进来，供撞配额横幅的「换来源继续」调用。 */
  sessionModelPickRef?: { current: SessionModelPick | null };
  modelPickerRequest?: number;
  onModelPickerRequestConsumed?: (nonce: number) => void;
  onSend: (
    message: string,
    model: string,
    effort: Effort,
    permissionMode: PermissionMode,
    files?: AttachedFile[],
    mentions?: MentionedResource[],
    opts?: {
      deliveryMode?: MessageDeliveryMode;
      builtInSkillIntent?: BuiltInSkillDraftIntent;
      providerId?: string | null;
      baselineRecovery?: boolean;
      managedSourceRecovery?: boolean;
      /** chat-text-quote:message 开头的 blockquote 为引用功能拼接产出。 */
      quotesEncoded?: boolean;
      /** Ordered semantic projection metadata for session/project/message chips. */
      agentReferences?: AgentInputReference[];
      /** Local display ranges for sent long-paste chips; never added to Agent text. */
      pastedTextRanges?: PastedTextRange[];
      /** Exact local display ranges for slash commands confirmed by this composer. */
      slashCommandRanges?: SlashCommandRange[];
      selectedSlashCommand?: UnifiedCommand;
      /**
       * New Maker 会异步创建会话并自己清理草稿，onSend 为保留编辑器
       * 始终返回 false。它在消息真正移交给新会话后调本回调，与
       * false（未接受）语义解耦。
       */
      onAccepted?: () => void;
      /** 远端乐观发送稍后永久失败时恢复本地 composer。 */
      onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
      /** 发送因补选目录暂缓时，由父组件在后续真正受理后完成原 composer 的清理。 */
      onDeferredAccepted?: () => void;
      /**
       * 标注烧录失败时中止发送而非降级发原图。仅在已有任务的发送上传：此时
       * 返回 false 会由本组件把点击时的正文、附件与笔迹原样恢复，用户可直接重试。
       */
      annotationBurnFailure?: 'abort';
    },
  ) => boolean | void | Promise<boolean | void>;
  /**
   * 用户开始往输入框里放内容：键盘 / 输入法输入、粘贴、开始语音输入（不含草稿恢复、
   * 语音回填、发送后清空等程序写入）。父组件据此提前启动 Agent；每次都会调用，节流由接收方负责。
   */
  onComposerTyping?: (leadingSlash?: boolean) => void;
  /** Includes recording, transcription and refinement, before preview text becomes a saved draft. */
  onComposerVoiceBusyChange?: (busy: boolean) => void;
  /** Capture source ownership before unmount; returned callback runs after detached ASR settles. */
  onComposerVoiceDetached?: () => (() => void) | undefined;
  /** Session ID for binding workingDir. When absent, folder picker is hidden. */
  sessionId?: string;
  /**
   * 已由 session/runtime 元数据确认的当前 Agent。null/undefined 表示身份尚未加载；
   * 不能用 vendorKey 的 Claude Code 默认回退冒充真实身份。
   */
  runtimeAgentKind?: AgentKind | null;
  runtimeEffective?: SessionRuntimeProfileProjection | null;
  runtimePending?: SessionRuntimePendingProjection | null;
  /** Host offers a baseline restoration attempt for this companion, not a connected source. */
  allowBaselineRecovery?: boolean;
  /** The bound model group can replace its disconnected source before dispatch. */
  allowManagedSourceSwitch?: boolean;
  /** Agent offered by the Cindy AI catalog for the next send of the saved task selection. */
  silentSwitchTarget?: AgentKind;
  /**
   * 会话的 Orca 角色(lead / worker;null = 已确认非协同;undefined = 元数据未加载)。
   * Orca Lead/Worker 复用统一的延迟交接切换事务；该字段仍用于协同面板与身份展示。
   */
  sessionOrcaRole?: string | null;
  /** Execution-device Worker binding, independent of the local Orca role. */
  sessionOrcaRemoteWorker?: boolean;
  /** Initial workingDir from session data. */
  initialWorkingDir?: string | null;
  /**
   * 远程 host alias;非空 = remote session。remote 的 workingDir 是远端主机路径,
   * 本地 slash skill 扫描 / @ 资源扫描不能按它读本机文件,故 remote 下退化为
   * desktop + agent-builtin 命令、关闭 @ 文件面板。null/undefined = 本地。
   */
  remoteHostId?: string | null;
  /** Draft route shares discovery with model calibration and submission. */
  sshCodexCatalogOverride?: SshCodexCatalog;
  /**
   * device-link 远程会话所属被控端 id(与 SSH remoteHostId 互斥)。非空 = 控制端在远程操控,
   * 此时模型 / fast / effort / 权限档 等**能力全部从被控端读**(经隧道),控制端"忘掉"本地能力。
   * 由 CCAgentSessionView(reactive remoteDeviceId)/ NewMakerDraftRoute(目标设备)传入;本地会话 undefined。
   */
  deviceLinkDeviceId?: string | null;
  /** deviceLinkDeviceId 那台电脑的名字(换 Agent 所在电脑的确认文案用)。 */
  deviceLinkDeviceName?: string | null;
  /**
   * Agent 在同账号另一台电脑上运行:那台电脑的 deviceId(null = 任务所在电脑)。只决定**模型目录**
   * (能力、供应商、可用引擎)从哪台读 —— 任务、文件、命令、斜杠命令、附件仍按任务所在电脑处理,
   * 切换模型也走任务所在电脑(由它转给那台的 Agent)。被控电脑上的任务(已建任务传被控电脑投影的值,
   * 草稿传草稿里的选择)只在传了 remoteAgentDevices 时生效。
   */
  agentDeviceId?: string | null;
  /** agentDeviceId 那台电脑的名字(模型选择器悬停 / 读屏用);未知时显示「另一台电脑」。 */
  agentDeviceName?: string | null;
  /**
   * 「Agent 在其他电脑运行」的可选目标(同账号电脑,不含任务所在电脑)。传了且非空时,模型面板
   * 左侧栏在任务所在电脑的供应商之后列出这些电脑上的供应商:草稿里选中会经 onUnifiedDraftSelect
   * 的 agentDevice 交给草稿层;已建任务里选中 = 把 Agent 挪过去。被控电脑上的任务(已建任务与建到
   * 被控电脑的草稿)只在那台支持远程 Agent 时传;SSH 任务不传。
   */
  remoteAgentDevices?: readonly { deviceId: string; name: string }[];
  catalogHostDeviceId?: string;
  /**
   * device-link「纯显示镜像」记忆 override:非空时优先于本机全局模型预设注入 ModelSelector,
   * 用于远程草稿 / 远程会话——非选中行读被控端镜像、改动经隧道写穿被控端,绝不碰控制端本地记忆
   * (newMakerDraft / providerModelMemory)。由 NewMakerDraftRoute(草稿)/
   * CCAgentSessionView(会话)用 deviceLinkModelMirror.makeMirrorAccessors 构建并传入。
   */
  modelMemoryOverride?: ModelMemoryAccessors;
  /** Initial model from session data. When provided, overrides activeModel. */
  initialModel?: string;
  draftModelPending?: boolean;
  /** Incrementing nonce to play a one-shot border highlight on the model selector pill (e.g. per-workdir auto-switch). */
  modelChangeCue?: number;
  /** Initial effort from session data. null explicitly means the model has no effort selector. */
  initialEffort?: Effort | null;
  /** 持久化基线档（session.runtimeBaseline.effort）。投影把 effort 折成 null→''（如远程
   * 切模把占位档据成固定档）时，胶囊回落它而不渲染字面量「低」——DB/实跑档位未变。 */
  baselineEffort?: Effort | null;
  /**
   * per-session 来源(供应商)初值。来自 session.providerId(null = 跟随默认路由)。
   * 决定 ModelSelector 来源栏高亮哪家;不传 = 跟随默认(显示列表首项为默认命中)。
   */
  initialProviderId?: string | null;
  /** Initial permissionMode from session data. When provided, overrides activePermissionMode. */
  initialPermissionMode?: PermissionMode;
  /**
   * 计划模式一级开关(与 permissionMode 正交)。会话内来自 chat store
   * (session.planModeEnabled 水合 + plan_mode_changed 回流镜像);草稿来自 draft store。
   */
  planModeEnabled?: boolean;
  /**
   * 计划模式切换回调 —— 持久化由父组件负责(会话内 makerChatStore.setPlanMode;
   * 草稿 patchVendorPrefs)。未提供 = 不显示计划模式入口。
   */
  onPlanModeChange?: (enabled: boolean) => void | Promise<void>;
  /**
   * Plugin Skills the `/` palette offers while their plugin is missing or disabled
   * here. Picking one clears the typed `/query` and calls onSelect; nothing is inserted.
   */
  pluginSkillSetup?: {
    entries: readonly PluginSkillSetupPaletteEntry[];
    onSelect: (skillName: string) => void;
  };
  /** Current Fast Mode state from the session store. */
  fastMode?: boolean | 'ultrafast';
  /** Called when the Fast Mode toggle changes. Captured device ID pins remote routing. */
  onFastModeChange?: (enabled: boolean | 'ultrafast', sourceRemoteDeviceId?: string) => void | Promise<void>;
  /** Callback when workingDir changes (for parent state sync). */
  onWorkingDirChange?: (dir: string | null) => void;
  /** When true, the input is disabled (e.g. during streaming). */
  disabled?: boolean;
  /** Block submissions while a draft-local picker is open, without locking typing. */
  sendBlocked?: boolean;
  draftModelStatus?: string | null;
  draftModelUnavailable?: boolean;
  /** Keep the unavailable saved model visible and open the model picker for recovery. */
  preserveDraftModel?: boolean;
  /** Freeze model/provider/effort/permission controls for audit-only tasks. */
  settingsLocked?: boolean;
  manualCompacting?: boolean;
  /** When true, shows Stop button instead of Send button. */
  isStreaming?: boolean;
  /**
   * F-QUEUE-1: "agent 忙"的派生判据。由 store/hook 负责把暂停队列排除掉;
   * ChatInput 只消费最终结果来决定 Stop / Send 按钮。
   */
  isAgentBusy?: boolean;
  /** Called when user clicks Stop button during streaming. */
  onStop?: () => void;
  /** Gate before starting voice input; return false to keep the recorder closed. */
  onBeforeVoiceInputStart?: () => boolean | Promise<boolean>;
  /** Optional local companion call action, separate from one-shot dictation. */
  onStartVoiceConversation?: () => void;
  voiceConversationDisabled?: boolean;
  /** Why the voice button is unavailable, when the reason is a call elsewhere. */
  voiceConversationDisabledReason?: string;
  voiceConversationActive?: boolean;
  /**
   * Pending messages live in MessageStream. This snapshot supports the
   * empty-composer steer shortcut and paused-queue jump-the-queue sends.
   */
  pendingQueue?: QueuedMessage[];
  /** True while the session's input queue is paused (Stop / restore / uncertain steer). */
  queuePaused?: boolean;
  /** Queue row currently loaded into this shared composer. */
  queueEditingClientId?: string | null;
  /** Save the shared composer's complete text/reference/attachment snapshot. */
  onQueueEditSubmit?: (
    clientId: string,
    content: SerializedComposerContent,
    files: AttachedFile[],
  ) => Promise<boolean>;
  /** Cancel queue editing and restore the normal composer draft. */
  onQueueEditCancel?: () => void;
  /**
   * Same-turn 插话: a queued row can be delivered into the currently-running
   * turn without waiting for FIFO drain. This is a delivery choice only; the
   * row's text/files/mentions snapshot stays the same as normal queue send.
   */
  onQueueSteer?: (clientId: string) => Promise<boolean>;
  /** Queue row ids currently being delivered through onQueueSteer. */
  steeringQueueClientIds?: string[];
  /** Chat messages — used to derive user message history for ↑/↓ navigation. */
  messages?: Array<{ role: string; content: string; quotesEncoded?: boolean }>;
  /** An idle task snapshot, or null while the latest message is awaiting a reply. */
  completedReplyRevision?: number | null;
  /** Custom placeholder text. Defaults to "今天我们做点什么呢~" */
  placeholder?: string;
  /**
   * 只读预览文案(首页任务建议悬停时的完整 prompt)。非空时盖在编辑器上显示,
   * 暂时遮住当前正文,不写入草稿;置回 null 即恢复原样。
   */
  previewPrompt?: string | null;
  /**
   * 输入框「正文不可改」锁定状态变化时回调(禁用 / 发送中 / 语音占用)。供外部写草稿的入口
   * (如首页建议点击填入)在锁定期间放弃写入,避免覆盖进行中的语音稿或待发正文。
   */
  onMutationLockChange?: (locked: boolean) => void;
  /** Controlled open state for FolderPickerPopover. When omitted, internal state is used. */
  folderPickerOpen?: boolean;
  /** Callback when FolderPickerPopover open state changes (controlled mode). */
  onFolderPickerOpenChange?: (open: boolean) => void;
  /** Whether to show the folder picker button. Defaults to true. */
  showFolderPicker?: boolean;
  /**
   * 渲染在 folder picker chip 左侧的额外 chips（同一行，folder 始终最右）。
   * 当前唯一使用方:NewMakerDraftRoute 把 WorktreeChipsRow 注入这里。
   */
  leftOfFolderPicker?: React.ReactNode;
  /**
   * External attachment management — when provided, ChatInput uses these
   * instead of its own internal useAttachments(). This allows a parent
   * component to manage attachments (e.g. for full-area drag-and-drop).
   */
  /** Callback fired after model is changed (for Fast Mode linkage etc.). */
  onModelDidChange?: (newModelId: string) => void;
  /**
   * Callback fired after effort is persisted. The parent should merge the exact
   * value into its session snapshot so it flows back as `initialEffort` without
   * waiting for a full refresh. Required for the SSoT wiring.
   */
  onEffortDidChange?: (
    newEffort: Effort,
    sourceSessionId?: string,
    sourceRemoteDeviceId?: string,
  ) => void;
  /**
   * Callback fired after permissionMode is persisted to server. Same contract
   * as `onEffortDidChange` — the parent should refresh its session snapshot.
   */
  onPermissionModeDidChange?: (newMode: PermissionMode) => void;
  /**
   * Callback fired after the source (provider) selection changes. Same SSoT
   * contract as `onModelDidChange`: the parent persists it (草稿态写进
   * VendorPrefs.providerId,会话态由 ChatInput 自身 update 落盘) and seeds it back
   * as `initialProviderId`. null = 清除显式选择,回落默认路由。
   */
  onProviderDidChange?: (newProviderId: string | null) => void;
  /**
   * 附件状态由调用方持有(必填)。原本 ChatInput 内部还 fallback 一份
   * `useAttachments(sessionId)`,但只要外部传了,内部那份就完全用不上,纯粹是
   * 1×useState + 4×useRef + 6×useCallback + 1×useEffect 的死分配,而且和外部那份
   * 写同一个 composerDraftStore 槽位会产生 race(切回 A 后附件丢失的根因)。
   * 把它改成必填,内部不再 fallback。
   */
  attachmentState: {
    attachments: AttachedFile[];
    hasAttachments: boolean;
    addFiles: (fileList: FileList | readonly File[]) => Promise<void>;
    addClipboardImage: (blob: Blob) => Promise<void>;
    rejections: { id: string; message: string }[];
    dismissRejection: (id: string) => void;
    clearRejections: () => void;
    addFolderPath: (folderPath: string, source?: 'task' | File) => void;
    pendingFoldersVersion: number;
    consumePendingFolders: () => PendingFolder[];
    addFileMention: (payload: { type: 'file'; relPath: string; name: string }) => void;
    pendingFileMentionsVersion: number;
    consumePendingFileMentions: () => Array<{ type: 'file'; relPath: string; name: string }>;
    removeFile: (id: string) => void;
    updateFile: (id: string, patch: Partial<AttachedFile>) => void;
    discardFiles: () => void;
    restoreFiles: (files: readonly AttachedFile[]) => AttachedFile[];
    clearFiles: () => void;
  };
  /**
   * `/` 与 `@` 弹窗的最大高度（px）。默认 400（chat view 沿用）；NewMaker 需要传更小的值，
   * 避免弹窗盖住 logo / worktree chips。
   */
  paletteMaxHeight?: number;
  /** Parent-owned drag state for full-page drop zones; mirrors the same hint inside the input card. */
  externalDragOver?: boolean;
  /** Composer drops stop propagation, so parent full-page drag state needs an explicit reset hook. */
  onComposerDropHandled?: () => void;
  /**
   * M35: Vendor lock — when provided, ModelSelector only shows models
   * belonging to this vendor ('cc' for Claude, 'codex' for OpenAI Codex).
   */
  vendorKey?: 'cc' | 'codex' | 'pi';
  /**
   * Optional override for the composerDraftStore key used to persist editor
   * content (and via attachmentState, attachments) across mount/unmount.
   * Defaults to `sessionId`. Pass an explicit sentinel (e.g. the new-maker
   * transient draft) when there is no real backend session yet but you still
   * want sidebar-switch survival. Backend calls (sessionService.update / etc.)
   * remain gated on the real `sessionId` and are unaffected.
   */
  draftKey?: string;
  /**
   * 关掉编辑器 mount 时的 autofocus。
   * 默认 false (= autofocus 开),保持 chat 模式 / new-maker 的"打开就能直接
   * 输入"。在 doc 模式右栏 (workdir-browse rail) 里必须传 true:
   *   Windows 中文 IME 在 contenteditable 获得焦点时进入 active 状态,
   *   会在 OS 层吞掉 Ctrl+Shift+F 这类组合键 — 用户进 doc 模式后第一次按
   *   会完全没反应,必须先点击非 contenteditable 区域让 IME 退出 active。
   *   把这个开关关掉,焦点不会自动落进 TipTap,IME 不 active,doc 模式
   *   的全文搜索快捷键开箱即用。
   */
  disableAutofocus?: boolean;
  /**
   * 父组件复用同一个 ChatInput 实例切换 storageKey (= session/draft) 后,
   * 是否把焦点放回编辑器。主会话视图需要它来保证 sidebar 切会话后可直接输入;
   * 嵌入式 rail / split pane 保持 false,避免抢走当前页面快捷键或其它 pane 的焦点。
   */
  focusOnStorageKeyChange?: boolean;
  /**
   * Each new non-null value (after mount) brings the caret back into the editor, e.g. picking
   * 「回复」 on a companion message puts its quote above this composer, ready to type the reply.
   */
  focusRequest?: unknown;
  shortcutFocusKey?: string;
  /**
   * Whether this composer should consume hardware send / voice / text commands.
   * Split panes keep every ChatInput mounted; only the focused owner may act.
   */
  ownsHardwareComposerActions?: boolean;
  /**
   * 附加只读引用目录列表(绝对路径)。
   * 与 onExtraDirsChange 成对出现:
   *   - 创建时(NewMakerDraftRoute):传 draft.extraDirs + 写 newMakerDraft store
   *   - 中途(CCAgentSessionView):传 session.extraDirs + 双 IPC(sessionService.update + maker.setExtraDirs)
   * 不传 / 传 undefined → 不显示引用目录段(老调用方零迁移)。Claude 与 Codex 共用;
   * 但「+」按钮本身在有 onNewGoal(新建目标入口)时两端都会出现。
   */
  onOpenProjectSettings?: () => void;
  extraDirs?: string[];
  onExtraDirsChange?: (next: string[]) => void | Promise<void>;
  /** 用户明确授予的附加可读写目录，与 extraDirs 的只读授权分开显示和保存。 */
  writableDirs?: string[];
  /** Main-owned writable picker 的一次性授权作用域；本机新增入口必须提供。 */
  writableGrantScope?: string;
  onWritableDirsChange?: (next: string[]) => void | Promise<void>;
  /** 会话态撤权使用路径意图，避免连续删除基于同一份旧 writableDirs 快照。 */
  onWritableDirRemove?: (path: string) => void | Promise<void>;
  /**
   * 「新建目标」入口回调(首页草稿态用):提供时「+」菜单显示「新建目标」,点击调它
   * (NewMakerDraftRoute 负责建会话 + setGoal)。会话态(有 sessionId)不需要传 ——
   * ChatInput 用内部 NewGoalDialog 处理。两端通用,与 vendor 无关。
   * initialObjective:点击时输入框里已有的文字(去空白),用作目标的默认内容。
   */
  onNewGoal?: (initialObjective: string) => void;
  /**
   * Per-model effort 记忆的外部存储 (typically NewMakerDraft store)。
   * 传入时:决定 newEffort 的优先级是 props 这份 > 组件内 effortByModelRef > model.defaultEffort。
   * 不传时:仅靠组件内 effortByModelRef (仅 ChatInput 单实例生命周期内有效)。
   * 给"+ New Maker"路径用,让用户上次为某 modelId 选过的 effort 跨实例 / 跨重启保留。
   * 一般会话内 (CCAgentSessionView) 不需要传,session 自己的 model+effort 已经是 DB SSoT。
   */
  rememberedEffortByModel?: Record<string, Effort>;
  /**
   * 配合 rememberedEffortByModel:当用户在某 modelId 上显式改 effort,
   * 或从某 modelId 切走时,这个回调把 (modelId → effort) 写回外部 store。
   * 内部 effortByModelRef 仍会同步写,做即时双保险。
   */
  onRememberedEffortChange?: (modelId: string, effort: Effort) => void;
  /** Enables wrapping for narrow split-pane layouts such as Orca. Defaults to false. */
  compactToolbar?: boolean;
  /** 强制使用紧凑单行工具栏；容器测宽也会自动进入同一状态。 */
  narrowToolbar?: boolean;
  /**
   * 隐藏模型运行时控件。伙伴模型链与故障接力由伙伴设置和宿主管理；
   * 权限仍使用标准 chip，允许用户随时调整当前任务的执行权限。
   */
  hideRuntimeControls?: boolean;
  showBuddyNewHint?: boolean;
  buddy?: SlashCommandBuddy;
  /**
   * 工具行采用更紧凑的视觉密度 (字号 -1px)。
   * 用于 doc rail 这种宽度受限的容器,与 compactToolbar (wrap 兜底) 正交:
   *   - dense=true 把控件本身压瘦, 一般就够单行塞下
   *   - compactToolbar 是宽度极端时的 wrap 兜底, split-pane 仍然需要
   * 默认 false (保持主会话视图的舒适字号)。
   */
  denseToolbar?: boolean;
  visualVariant?: 'default' | 'create-agent';
  middleToolbarSlot?: ReactNode;
  compactMiddleToolbarSlot?: ReactNode;
  /**
   * Slot rendered INSIDE the input card, above the textarea, sharing the same
   * rounded border / focus-within highlight. Used by Orca mode for the
   * "Lead·Claude → Worker [Codex ▾]" header strip. Reuses the same
   * fused-wrapper trick as PendingQueuePanel — when present, the outer wrapper
   * takes ownership of the border so the slot + textarea look like one card
   * with a hairline divider.
   */
  topSlot?: React.ReactNode;
  /** An owning task view can place header controls inside its native running-status row. */
  composerHeaderTarget?: HTMLElement | null;
  /**
   * 协同模式入口 (Claude / Codex Lead session 中途 toggle Worker)。
   * 提供时:与目标模式、计划模式同级渲染在 composer「+」菜单;
   *        ON 态点击菜单项即触发关闭 (由 parent 决定确认弹窗)。
   * 不提供时:菜单里不渲染该项。
   * 状态完全由 parent 持有 (controlled);ChatInput 只做展示与事件转发。
   */
  collaboration?: CollaborationMenuConfig;
  /** Persistent teammates available as structured message targets in this task. */
  botMentions?: readonly ComposerBotMention[];
  /** 新任务的「让插件选」(只有新任务草稿传)。 */
  pluginModels?: PluginModelsPickerProps;
  /** 新任务的模型组(只有新任务草稿传)。 */
  modelGroups?: ModelGroupsPickerProps;
  readModelGroupDevices?(): void | (() => void);
  /**
   * 插件提供的执行引擎(docs/plans/acp-plugin-bridge.md)。只有本机新任务草稿在至少有一个引擎时传。
   * 选中引擎时：模型 pill 显示引擎与模型，权限只给引擎的两档，计划模式等内置引擎专属入口不出现，
   * 发送不按内置模型的来源检查拦截(由草稿层走引擎自己的创建路径)。
   */
  pluginEngines?: PluginEnginesPickerProps;
  /**
   * 运行在插件引擎上的已建任务(sessions.agent_kind = 'acp')。传入时模型 pill 只列该引擎的模型，
   * 不出现内置引擎切换、深度、Fast、计划模式；发送不做内置来源检查。
   */
  pluginEngineSession?: PluginEngineSessionPickerProps;
  /**
   * 新会话统一模型选择器(model-selector-unified M5)的**选中直通**。
   *
   * 传入 = 这条 composer 的模型 pill 用统一面板,而且它是**草稿**:面板里的一行自带引擎
   * (推荐 ⊕ 用户 override ⊕ 收藏副本),所以选中要连引擎一起落 —— ChatInput 把
   * (vendor, providerId, modelId, effort, fast, 收藏锚点) 一次交给草稿层写 newMakerDraft,
   * 不走 onProviderDidChange / onModelDidChange 那条按「当前引擎」二次解析的链路(它在
   * 跨引擎行上会拿旧引擎的档位表把档清空)。
   *
   * 已建会话不传:那边换引擎有损,跨引擎行走 performAgentSwitch 事务(M6)。
   *
   * `modelId` 是**选中引擎的 wire model id**(不是面板行的归一化 id):它会直接落进
   * `lastByVendor.model` 并原样进 createSession,写错就是首条请求路由到一个不存在的模型。
   */
  onUnifiedDraftSelect?: (selection: {
    vendor: 'cc' | 'codex' | 'pi';
    providerId: string;
    /** 选中引擎的 **wire model id**。 */
    modelId: string;
    effort?: Effort;
    fast: boolean | 'ultrafast';
    favoriteUid: string | null;
    /** 来自配置浮层「恢复推荐」，不得把推荐档重新写成用户 override。 */
    resetToRecommended?: true;
    /**
     * 只在传了 remoteAgentDevices 时出现:这一行属于哪台电脑(null = 本机)。与当前
     * agentDeviceId 不同 = 连 Agent 的运行位置一起换。
     */
    agentDevice?: UnifiedSelectionAgentDevice;
  }) => void;
  /**
   * 统一面板里被选中的收藏锚点 uid(与 onUnifiedDraftSelect 成对,由草稿层持有)。
   * 语义见 ModelSelectorProps.selectedFavoriteUid。
   */
  selectedFavoriteUid?: string | null;
}

/** 本机模型全局预设的读写器(本机目录的选择器共用一份,引用稳定)。 */
const LOCAL_MODEL_MEMORY: ModelMemoryAccessors = {
  editMany: editProviderModelMemoryBatch,
  getEffort: getProviderModelEffort,
  setEffort: setProviderModelEffort,
  setChoice: setProviderModelChoice,
  getFast: getProviderModelFast,
  setFast: setProviderModelFast,
  getThinking: getProviderModelThinking,
  setThinking: setProviderModelThinking,
  clearThinking: clearProviderModelThinking,
  // 「恢复推荐」= 删记忆键(跟随目录新默认),不是把这一版的默认快照写回去。
  // device-link 镜像没有这两个入口(隧道协议没有删除那一笔),按各自能力退化。
  clearEffort: clearProviderModelEffort,
  clearFast: clearProviderModelFast,
};

/**
 * SSH 项目的本机预设:Codex 的档位跟着远端清单走,不读写本机预设(同名模型的本机记忆
 * 属于本机来源);Claude Code / Pi 仍用本机目录,照常读写。
 */
const SSH_PROJECT_MODEL_MEMORY: ModelMemoryAccessors = (() => {
  const local = (agent: AgentKind) => agent !== 'codex';
  return {
    supportsAgent: local,
    getEffort: (agent, providerId, modelId) =>
      local(agent) ? getProviderModelEffort(agent, providerId, modelId) : undefined,
    setEffort: (agent, providerId, modelId, effort) => {
      if (local(agent)) setProviderModelEffort(agent, providerId, modelId, effort);
    },
    setChoice: (agent, providerId, modelId, effort) => {
      if (local(agent)) setProviderModelChoice(agent, providerId, modelId, effort);
    },
    getFast: (agent, providerId, modelId) =>
      local(agent) ? getProviderModelFast(agent, providerId, modelId) : undefined,
    setFast: (agent, providerId, modelId, enabled) => {
      if (local(agent)) setProviderModelFast(agent, providerId, modelId, enabled);
    },
    getThinking: (agent, providerId, modelId) =>
      local(agent) ? getProviderModelThinking(agent, providerId, modelId) : undefined,
    setThinking: (agent, providerId, modelId, enabled) => {
      if (local(agent)) setProviderModelThinking(agent, providerId, modelId, enabled);
    },
    clearThinking: (agent, providerId, modelId) => {
      if (local(agent)) clearProviderModelThinking(agent, providerId, modelId);
    },
    clearEffort: (agent, providerId, modelId) => {
      if (local(agent)) clearProviderModelEffort(agent, providerId, modelId);
    },
    clearFast: (agent, providerId, modelId) => {
      if (local(agent)) clearProviderModelFast(agent, providerId, modelId);
    },
  };
})();

/**
 * 把已有任务里选定的档位 / Fast 记进**这个模型所在目录**的那份记忆:deviceId = null 写任务所在电脑
 * 那份(本机任务 = 本机预设,被控电脑上的任务 = 被控电脑的镜像,没有镜像就不写),否则写本机为
 * 那台电脑单独记的一份。只写模型档位,不碰新建任务记忆。来源缺失时不写。
 */
function rememberCatalogModelPrefs(
  deviceId: string | null,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
  patch: { effort?: Effort; fast?: boolean | 'ultrafast' },
  taskComputerMemory: ModelMemoryAccessors | undefined,
): void {
  if (!providerId || !modelId) return;
  const memory = deviceId ? agentDeviceModelMemoryAccessors(deviceId) : taskComputerMemory;
  if (!memory) return;
  if (patch.effort !== undefined) memory.setEffort(agent, providerId, modelId, patch.effort);
  if (patch.fast !== undefined) memory.setFast(agent, providerId, modelId, patch.fast);
}

/** 统一模型选择器联合列表的候选引擎全集(与 SELECTABLE_VENDORS 同一顺序)。 */
const UNIFIED_AGENT_KINDS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

/** AgentKind → NewMaker vendor(useAvailableAgents 用 vendor 口径)。 */
function agentKindToVendor(kind: AgentKind): 'cc' | 'codex' | 'pi' {
  return kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'cc';
}

function vendorKeyToAgentKind(v?: 'cc' | 'codex' | 'pi'): AgentKind | null {
  if (v === 'cc') return 'claude-code';
  if (v === 'codex') return 'codex';
  if (v === 'pi') return 'pi';
  return null;
}

/**
 * Tiptap/ProseMirror 不会自动把光标滚入视野（与 <textarea> 不同）。
 * 当编辑器套了 max-height + overflow-y:auto 容器时，连续输入或换行
 * 会让光标越界、被 overflow 裁掉。这里手动同步：
 *   1. 找到 .ProseMirror 滚动容器
 *   2. 用 view.coordsAtPos(selection.head) 拿到光标 viewport 坐标
 *   3. 若光标 y 越过容器可视下边界 → 滚到底部；越过上边界 → 滚到顶部
 *
 * 只在光标真的越界时调整 scrollTop，不无脑 scroll 到底——避免覆盖
 * 用户主动向上翻看历史输入时被强制拖回底部的体感问题。
 */
function scrollCaretIntoView(editor: Editor, position?: number): void {
  if (editor.isDestroyed) return;
  const view = editor.view;
  const scroller = view.dom as HTMLElement; // .ProseMirror element
  if (!scroller) return;
  // 仅当容器真有溢出滚动时才需要处理
  if (scroller.scrollHeight <= scroller.clientHeight) return;
  try {
    const head = position ?? view.state.selection.head;
    const caret = view.coordsAtPos(head);
    const box = scroller.getBoundingClientRect();
    // caret.bottom > box.bottom：光标在视口下方 → 把它滚进来
    const PAD = 4; // 给一点呼吸空间
    if (caret.bottom > box.bottom - PAD) {
      scroller.scrollTop += caret.bottom - (box.bottom - PAD);
    } else if (caret.top < box.top + PAD) {
      scroller.scrollTop -= box.top + PAD - caret.top;
    }
  } catch {
    // coordsAtPos 在某些极端瞬间（doc 刚 setContent 完）会抛——
    // 退化为最暴力的"滚到底"，对追底场景仍然正确
    scroller.scrollTop = scroller.scrollHeight;
  }
}

function scrollVoiceInputDraftEndIntoView(editor: Editor): void {
  if (editor.isDestroyed) return;
  const view = editor.view;
  const scroller = view.dom as HTMLElement;
  if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return;
  // The voice caret widget sits at the draft end, so it is the most precise
  // anchor; fall back to the ghost-text span, then to the native caret.
  const anchor =
    scroller.querySelector<HTMLElement>('[data-voice-caret]') ??
    scroller.querySelector<HTMLElement>('[data-voice-draft-inline="true"]');
  if (!anchor) {
    scrollCaretIntoView(editor);
    return;
  }
  const draftBox = anchor.getBoundingClientRect();
  const scrollerBox = scroller.getBoundingClientRect();
  const PAD = 4;
  if (draftBox.bottom > scrollerBox.bottom - PAD) {
    scroller.scrollTop += draftBox.bottom - (scrollerBox.bottom - PAD);
  } else if (draftBox.bottom < scrollerBox.top + PAD) {
    scroller.scrollTop -= scrollerBox.top + PAD - draftBox.bottom;
  }
}

/**
 * Is the editor document "empty" (no text and no chips)? Used to mimic the
 * textarea's `message.trim().length > 0` gate for the Send button.
 */
function isEditorEmpty(editor: Editor | null): boolean {
  if (!editor) return true;
  return composerDocIsEmpty(editor.state.doc);
}

/**
 * 合成激活(「+」按钮打开统一建议面板,Codex 模式)的 query 推导:
 * 不向文档插入 `@`,query = 锚点→光标之间的纯文本。返回 null 表示锚点失效
 * (光标移到锚点前 / 跨段落 / 中间出现空白、chip 或换行),此时
 * ChatInput 会清掉合成锚点、关闭面板。
 */
function deriveSyntheticAtQuery(editor: Editor, anchor: number, rangeEnd: number): string | null {
  const { state } = editor;
  const { selection, doc } = state;
  // 点击「+」前可能已有文本选区。synthetic anchor 就落在 selection.from，
  // 选区未变化时仍是空查询；用户继续输入后 ProseMirror 会自然替换选区并折叠光标，
  // 后续字符再按 anchor → caret 推导 query。
  if (!selection.empty) return selection.from === anchor ? '' : null;
  const pos = selection.from;
  if (pos < anchor || pos > rangeEnd || anchor > doc.content.size || rangeEnd > doc.content.size) {
    return null;
  }
  let $anchor;
  let $pos;
  try {
    $anchor = doc.resolve(anchor);
    $pos = doc.resolve(pos);
  } catch {
    return null;
  }
  if ($anchor.parent.type.name !== 'paragraph' || $anchor.parent !== $pos.parent) return null;
  // textBetween 用占位符替换非文本节点(chip / hardBreak),含占位符或空白即失效。
  const text = doc.textBetween(anchor, pos, '￼', '￼');
  if (/[\s￼]/.test(text)) return null;
  return text;
}

/**
 * Pi 切模/切来源时随 selection 携带的目标模型思考开关意图。
 *
 * 与思考开关展示同一口径：记忆缺失按 UI 默认（开）处理；引擎/来源/模型未知时
 * 返回 undefined（不猜、不改 Pi 现状）。Pi 的 set_model 不重置 thinking level，
 * 不带上这个意图就会让上一个模型的 off/旧档位漂移到新模型。
 */
function resolveModelThinkingIntent(input: {
  kind: Parameters<typeof getProviderModelThinking>[0] | null | undefined;
  providerId: string | null | undefined;
  modelId: string | null | undefined;
  memory: ModelMemoryAccessors | undefined;
  deviceLinkDeviceId: string | null | undefined;
}): boolean | undefined {
  const { kind, providerId, modelId, memory, deviceLinkDeviceId } = input;
  if (!kind || !providerId || !modelId) return undefined;
  const remembered =
    memory?.getThinking?.(kind, providerId, modelId) ??
    (!deviceLinkDeviceId ? getProviderModelThinking(kind, providerId, modelId) : undefined);
  return remembered ?? true;
}

// A pasted-text chip that contains CR or NUL emits both its legacy text
// attribute and a JSON-preserving attribute. Bound the scan proportionally to
// the plain-text payload: valid quoted content can expand to 13 HTML characters
// per source character across both attributes.
const BASE_OVERSIZED_CLIPBOARD_HTML_CHARS = 32_000_000;
const OVERSIZED_CLIPBOARD_HTML_CHARS_PER_TEXT_CHAR = 13;
const CINDY_COMPOSER_CLIPBOARD_MIME = 'application/x-cindy-composer-clipboard-v1';
const MAX_OVERSIZED_CLIPBOARD_TAGS = 50_000;
const MAX_OVERSIZED_CLIPBOARD_ATOMS = 256;
const MAX_OVERSIZED_CLIPBOARD_LIST_DEPTH = 32;
// The supported session-message reference payload is 12K characters. Its
// clipboard HTML may expand each character several-fold through entity
// escaping, so the per-tag cap must cover that payload while remaining bounded.
const MAX_OVERSIZED_CLIPBOARD_ATOM_TAG_LENGTH = 96_000;
// A 12K agent-text reference may take about 72K after HTML escaping. Permit
// multiple such references while keeping the temporary DOM parse bounded.
const MAX_OVERSIZED_CLIPBOARD_ATOM_BYTES = 2_000_000;

interface OversizedClipboardListItem {
  marker: string;
  continuationIndent: string;
  firstParagraph: boolean;
}

interface OversizedClipboardList {
  name: 'ol' | 'ul';
  indent: string;
  start: number;
  marker: string;
  separator: string;
  itemCount: number;
  currentItem: OversizedClipboardListItem | null;
}

function getOversizedClipboardHtmlBudget(textLength: number): number {
  return Math.max(
    BASE_OVERSIZED_CLIPBOARD_HTML_CHARS,
    (textLength + MAX_OVERSIZED_CLIPBOARD_ATOM_BYTES) *
      OVERSIZED_CLIPBOARD_HTML_CHARS_PER_TEXT_CHAR,
  );
}

function getOpenClipboardListContext(
  html: string,
  text: string,
): OversizedClipboardList | null {
  const firstTagStart = html.indexOf('<');
  if (firstTagStart < 0) return null;
  const firstTag = readClipboardHTMLTag(html, firstTagStart);
  if (!firstTag || firstTag.closing) return null;
  const sliceData = readClipboardTagAttributes(firstTag).get('data-pm-slice');
  const match = sliceData && /^(\d+) (\d+)(?: -(\d+))? (.+)$/.exec(sliceData);
  if (!match || Number(match[1]) < 1 || Number(match[2]) < 1) return null;

  let context: unknown;
  try {
    context = JSON.parse(match[4]);
  } catch {
    return null;
  }
  if (!Array.isArray(context)) return null;
  let listName: 'ol' | 'ul' | null = null;
  for (let index = 0; index < context.length; index += 2) {
    if (context[index] === 'orderedList') listName = 'ol';
    else if (context[index] === 'bulletList') listName = 'ul';
  }
  if (!listName) return null;

  // Open ProseMirror slices omit the source list tags. The paired plain-text
  // flavor still carries the selected item's exact marker and indentation.
  const markerMatch = listName === 'ol'
    ? /^([ \t]*)(\d+)([.)])([ \t]+)|^([ \t]*)(\d+)(、)/.exec(text)
    : /^([ \t]*)([+*•-])([ \t]+)/.exec(text);
  if (!markerMatch) return null;
  const marker = markerMatch[0];
  const isCjkOrderedMarker = listName === 'ol' && markerMatch[7] !== undefined;
  const listMarker = listName === 'ol'
    ? (isCjkOrderedMarker ? markerMatch[7] : markerMatch[3])
    : markerMatch[2];
  const start = listName === 'ol'
    ? Number(isCjkOrderedMarker ? markerMatch[6] : markerMatch[2])
    : 1;
  if (!Number.isSafeInteger(start) || start < 1) return null;
  const indent = listName === 'ol'
    ? (isCjkOrderedMarker ? markerMatch[5] : markerMatch[1])
    : markerMatch[1];
  const separator = listName === 'ol'
    ? (isCjkOrderedMarker ? '' : markerMatch[4])
    : markerMatch[3];
  return {
    name: listName,
    indent,
    start,
    marker: listMarker,
    separator,
    itemCount: 1,
    currentItem: {
      marker,
      continuationIndent: ' '.repeat(expandedClipboardIndentWidth(marker)),
      firstParagraph: true,
    },
  };
}

function expandedClipboardIndentWidth(text: string): number {
  let column = 0;
  for (const character of text) {
    column += character === '\t' ? 4 - (column % 4) : 1;
  }
  return column;
}

interface ClipboardHTMLTag {
  end: number;
  name: string;
  closing: boolean;
  raw: string;
}

/** Read a single HTML tag without treating `>` inside quoted attributes as its end. */
function readClipboardHTMLTag(html: string, start: number): ClipboardHTMLTag | null {
  if (html[start] !== '<' || html.startsWith('<!--', start)) return null;
  let index = start + 1;
  while (/\s/.test(html[index] ?? '')) index += 1;
  const closing = html[index] === '/';
  if (closing) index += 1;
  const nameStart = index;
  while (/[A-Za-z0-9:-]/.test(html[index] ?? '')) index += 1;
  if (index === nameStart) return null;
  const name = html.slice(nameStart, index).toLowerCase();
  let quote = '';
  for (; index < html.length; index += 1) {
    const character = html[index];
    if (quote) {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '>') {
      const raw = html.slice(start, index + 1);
      return {
        end: index + 1,
        name,
        closing,
        raw,
      };
    }
  }
  return null;
}

function decodeClipboardHTMLAttribute(value: string): string {
  const decoder = document.createElement('textarea');
  decoder.innerHTML = value;
  return decoder.value;
}

function escapeClipboardHTMLAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function readClipboardTagAttributes(
  tag: ClipboardHTMLTag,
  names?: Set<string>,
): Map<string, string> {
  const nameMatch = /^<\s*[A-Za-z0-9:-]+/.exec(tag.raw);
  const attributes = new Map<string, string>();
  if (!nameMatch) return attributes;
  const source = tag.raw.slice(nameMatch[0].length, -1);
  let index = 0;
  while (index < source.length) {
    while (/\s|\//.test(source[index] ?? '')) index += 1;
    const nameStart = index;
    while (/[A-Za-z0-9_:-]/.test(source[index] ?? '')) index += 1;
    if (index === nameStart) {
      index += 1;
      continue;
    }
    const name = source.slice(nameStart, index).toLowerCase();
    while (/\s/.test(source[index] ?? '')) index += 1;
    let value = '';
    if (source[index] === '=') {
      index += 1;
      while (/\s/.test(source[index] ?? '')) index += 1;
      const quote = source[index] === '"' || source[index] === "'" ? source[index++] : '';
      const valueStart = index;
      if (quote) {
        while (index < source.length && source[index] !== quote) index += 1;
        value = source.slice(valueStart, index);
        if (source[index] === quote) index += 1;
      } else {
        while (index < source.length && !/[\s>]/.test(source[index])) index += 1;
        value = source.slice(valueStart, index);
      }
    }
    if (!attributes.has(name) && (!names || names.has(name))) {
      attributes.set(name, decodeClipboardHTMLAttribute(value));
    }
  }
  return attributes;
}

const MENTION_CLIPBOARD_ATTRIBUTES = new Set([
  'data-mention-chip',
  'data-kind',
  'data-label',
  'data-path',
  'data-titled',
  'data-agent-text',
  'data-agent-text-truncated',
  'data-source-label',
  'data-source-description',
  'data-plugin-id',
]);
const QUOTE_CLIPBOARD_ATTRIBUTES = new Set([
  'data-composer-quote',
  'data-quote-text',
  'data-source-path',
  'data-start-line',
  'data-end-line',
]);
const CLIPBOARD_MENTION_KINDS = new Set([
  'agent',
  'bot',
  'browser-tab',
  'desktop-window',
  'dir',
  'file',
  'plugin-capability',
  'plugin-resource',
  'project',
  'session',
  'slash',
  'todo',
]);

/**
 * Rebuild only supported reference atoms from oversized clipboard HTML.
 * The HTML parser never sees the original large body: a bounded tag scan extracts
 * a small allowlisted atom set, and ordinary text remains in pasted-text chips.
 */
function parseOversizedStructuredClipboard(
  html: string,
  text: string,
  schema: Schema,
  editor: Editor | null,
  displayForText: (text: string) => string,
): Slice | null {
  const htmlBudget = getOversizedClipboardHtmlBudget(text.length);
  if (!html || html.length > htmlBudget || !editor) return null;

  const atomTags: string[] = [];
  const atomHtmlTextRanges: Array<{
    start: number;
    end: number;
    order: number;
    quoteSeparatorBefore?: boolean;
    quoteSeparatorAfter?: boolean;
  }> = [];
  type PastedTextProjection =
    | { kind: 'text'; text: string }
    | { kind: 'plain-clipboard'; textLength: number; lineBreaks: number; continuationIndent: string };
  const pastedTextHtmlRanges: Array<{
    start: number;
    end: number;
    order: number;
    projection: PastedTextProjection;
  }> = [];
  const clipboardLists: OversizedClipboardList[] = [];
  const openListContext = getOpenClipboardListContext(html, text);
  if (openListContext) clipboardLists.push(openListContext);
  const openListContextDepth = clipboardLists.length;
  const clipboardTextParts: string[] = [];
  const pendingClipboardText: string[] = [];
  let clipboardTextLength = 0;
  let paragraphCount = 0;
  let paragraphSeparatorIndex: number | null = null;
  let paragraphHasContent = false;
  let paragraphIsQuoteOnly = false;
  let previousParagraphIsQuote = false;
  let pendingInlineQuoteAtomIndex: number | null = null;
  let alignmentOrder = 0;
  let clipboardTextDecoder: HTMLTextAreaElement | null = null;
  const flushClipboardText = (): boolean => {
    if (pendingClipboardText.length === 0) return true;
    try {
      const decoder = clipboardTextDecoder ?? (clipboardTextDecoder = document.createElement('textarea'));
      decoder.innerHTML = pendingClipboardText.join('');
      const decoded = decoder.value;
      clipboardTextParts.push(decoded);
      clipboardTextLength += decoded.length;
      pendingClipboardText.length = 0;
      return true;
    } catch {
      return false;
    }
  };
  let atomBytes = 0;
  let tagCount = 0;
  let activeAtom: { name: string; depth: number; index: number; textStart: number } | null = null;
  let activePastedText: {
    name: string;
    depth: number;
    textStart: number;
    order: number;
    projection: PastedTextProjection;
  } | null = null;
  let index = 0;
  while (index < html.length) {
    const start = html.indexOf('<', index);
    if (start < 0) {
      if (html.slice(index) && !activeAtom && !activePastedText) {
        if (pendingInlineQuoteAtomIndex !== null) {
          const quoteRange = atomHtmlTextRanges[pendingInlineQuoteAtomIndex];
          if (quoteRange) quoteRange.quoteSeparatorAfter = true;
          pendingInlineQuoteAtomIndex = null;
        }
        paragraphHasContent = true;
        paragraphIsQuoteOnly = false;
      }
      pendingClipboardText.push(html.slice(index));
      break;
    }
    if (start > index) {
      if (!activeAtom && !activePastedText) {
        if (pendingInlineQuoteAtomIndex !== null) {
          const quoteRange = atomHtmlTextRanges[pendingInlineQuoteAtomIndex];
          if (quoteRange) quoteRange.quoteSeparatorAfter = true;
          pendingInlineQuoteAtomIndex = null;
        }
        paragraphHasContent = true;
        paragraphIsQuoteOnly = false;
      }
      pendingClipboardText.push(html.slice(index, start));
    }
    if (html.startsWith('<!--', start)) {
      const endComment = html.indexOf('-->', start + 4);
      if (endComment < 0) return null;
      index = endComment + 3;
      continue;
    }
    const tag = readClipboardHTMLTag(html, start);
    if (!tag) return null;
    index = tag.end;
    tagCount += 1;
    if (tagCount > MAX_OVERSIZED_CLIPBOARD_TAGS) return null;
    if (activePastedText) {
      if (!tag.closing && tag.name === activePastedText.name) {
        activePastedText.depth += 1;
      } else if (tag.closing && tag.name === activePastedText.name) {
        activePastedText.depth -= 1;
        if (activePastedText.depth === 0) {
          if (!flushClipboardText()) return null;
          pastedTextHtmlRanges.push({
            start: activePastedText.textStart,
            end: clipboardTextLength,
            order: activePastedText.order,
            projection: activePastedText.projection,
          });
          activePastedText = null;
        }
      }
      continue;
    }
    if (activeAtom) {
      if (!tag.closing && tag.name === activeAtom.name) {
        activeAtom.depth += 1;
      } else if (tag.closing && tag.name === activeAtom.name) {
        activeAtom.depth -= 1;
        if (activeAtom.depth === 0) {
          if (!flushClipboardText()) return null;
          const atomRange = atomHtmlTextRanges[activeAtom.index];
          if (!atomRange) return null;
          atomRange.start = activeAtom.textStart;
          atomRange.end = clipboardTextLength;
          activeAtom = null;
        }
      }
      if (activeAtom) continue;
    }
    if (tag.closing && tag.name === 'li') {
      const currentList = clipboardLists.at(-1);
      if (currentList) currentList.currentItem = null;
    } else if (tag.closing && (tag.name === 'ol' || tag.name === 'ul')) {
      const currentList = clipboardLists.at(-1);
      if (!currentList || currentList.name !== tag.name) return null;
      if (clipboardLists.length > openListContextDepth) clipboardLists.pop();
    } else if (!tag.closing && (tag.name === 'ol' || tag.name === 'ul')) {
      if (clipboardLists.length >= MAX_OVERSIZED_CLIPBOARD_LIST_DEPTH) return null;
      const parentItem = clipboardLists.at(-1)?.currentItem;
      const listAttrs = readClipboardTagAttributes(
        tag,
        new Set(['start', 'data-marker', 'data-separator']),
      );
      const isOrdered = tag.name === 'ol';
      const parsedStart = Number(listAttrs.get('start'));
      const startNumber =
        Number.isSafeInteger(parsedStart) && parsedStart > 0 ? parsedStart : 1;
      const rawMarker = listAttrs.get('data-marker');
      const marker = isOrdered
        ? rawMarker === ')' || rawMarker === '、'
          ? rawMarker
          : '.'
        : rawMarker === '+' || rawMarker === '*' || rawMarker === '•'
          ? rawMarker
          : '-';
      const rawSeparator = listAttrs.get('data-separator');
      const separator =
        isOrdered && marker === '、'
          ? ''
          : rawSeparator && /^[ \t]+$/.test(rawSeparator)
            ? rawSeparator
            : ' ';
      clipboardLists.push({
        name: tag.name,
        indent: parentItem?.continuationIndent ?? '',
        start: startNumber,
        marker,
        separator,
        itemCount: 0,
        currentItem: null,
      });
    } else if (!tag.closing && tag.name === 'li') {
      const currentList = clipboardLists.at(-1);
      if (!currentList) return null;
      const itemNumber = currentList.start + currentList.itemCount;
      if (!Number.isSafeInteger(itemNumber) || itemNumber < 1) return null;
      currentList.itemCount += 1;
      const itemMarker =
        currentList.name === 'ol' ? `${itemNumber}${currentList.marker}` : currentList.marker;
      const marker = `${currentList.indent}${itemMarker}${currentList.separator}`;
      currentList.currentItem = {
        marker,
        continuationIndent: ' '.repeat(expandedClipboardIndentWidth(marker)),
        firstParagraph: true,
      };
    }
    if (!tag.closing && tag.name === 'p') {
      paragraphSeparatorIndex = null;
      paragraphHasContent = false;
      paragraphIsQuoteOnly = false;
      if (paragraphCount > 0) {
        paragraphSeparatorIndex = pendingClipboardText.length;
        pendingClipboardText.push(previousParagraphIsQuote ? '\n\n' : '\n');
      }
      paragraphCount += 1;
      const listItem = clipboardLists.at(-1)?.currentItem;
      if (listItem) {
        pendingClipboardText.push(
          listItem.firstParagraph ? listItem.marker : listItem.continuationIndent,
        );
        listItem.firstParagraph = false;
      }
    } else if (tag.closing && tag.name === 'p') {
      previousParagraphIsQuote = paragraphIsQuoteOnly;
      paragraphSeparatorIndex = null;
      pendingInlineQuoteAtomIndex = null;
    } else if (!tag.closing && tag.name === 'br') {
      if (pendingInlineQuoteAtomIndex !== null) {
        const quoteRange = atomHtmlTextRanges[pendingInlineQuoteAtomIndex];
        if (quoteRange) quoteRange.quoteSeparatorAfter = true;
        pendingInlineQuoteAtomIndex = null;
      }
      paragraphHasContent = true;
      pendingClipboardText.push('\n');
      const listItem = clipboardLists.at(-1)?.currentItem;
      if (listItem) pendingClipboardText.push(listItem.continuationIndent);
    }
    if (tag.closing || (tag.name !== 'span' && tag.name !== 'div')) continue;

    const isMention = /\bdata-mention-chip(?:\s|=|\/|>)/i.test(tag.raw);
    const isQuote = /\bdata-composer-quote(?:\s|=|\/|>)/i.test(tag.raw);
    const isPastedTextChip = /\bdata-pasted-text-chip(?:\s|=|\/|>)/i.test(tag.raw);
    if (!isMention && !isQuote && !isPastedTextChip) continue;
    if (isPastedTextChip) {
      if (pendingInlineQuoteAtomIndex !== null) {
        const quoteRange = atomHtmlTextRanges[pendingInlineQuoteAtomIndex];
        if (quoteRange) quoteRange.quoteSeparatorAfter = true;
        pendingInlineQuoteAtomIndex = null;
      }
      paragraphHasContent = true;
      if (tag.name !== 'span' || tag.raw.length > htmlBudget) return null;
      const attributes = readClipboardTagAttributes(
        tag,
        new Set([
          'data-pasted-text-json',
          'data-pasted-text-length',
          'data-pasted-text-line-breaks',
        ]),
      );
      let pastedText: string | undefined;
      const jsonText = attributes.get('data-pasted-text-json');
      if (jsonText !== undefined) {
        try {
          const parsed: unknown = JSON.parse(jsonText);
          if (typeof parsed === 'string') pastedText = parsed;
        } catch {
          return null;
        }
      } else {
        pastedText = readClipboardTagAttributes(
          tag,
          new Set(['data-pasted-text']),
        ).get('data-pasted-text');
      }
      if (pastedText !== undefined && pastedText.length > text.length) return null;
      if (!flushClipboardText()) return null;
      const textStart = clipboardTextLength;
      const order = alignmentOrder++;
      const listItem = clipboardLists.at(-1)?.currentItem;
      let projection: PastedTextProjection;
      if (pastedText !== undefined) {
        projection = {
          kind: 'text',
          text: listItem
            ? pastedText.replace(/\n/g, `\n${listItem.continuationIndent}`)
            : pastedText,
        };
      } else {
        const rawLength = attributes.get('data-pasted-text-length');
        const rawLineBreaks = attributes.get('data-pasted-text-line-breaks');
        if (
          rawLength === undefined ||
          rawLineBreaks === undefined ||
          !/^(?:0|[1-9]\d*)$/.test(rawLength) ||
          !/^(?:0|[1-9]\d*)$/.test(rawLineBreaks)
        ) {
          return null;
        }
        const textLength = Number(rawLength);
        const lineBreaks = Number(rawLineBreaks);
        if (
          !Number.isSafeInteger(textLength) ||
          !Number.isSafeInteger(lineBreaks) ||
          textLength <= LONG_PASTE_MAX_CHARS ||
          textLength > text.length ||
          lineBreaks < 0 ||
          lineBreaks > textLength
        ) {
          return null;
        }
        projection = {
          kind: 'plain-clipboard',
          textLength,
          lineBreaks,
          continuationIndent: listItem?.continuationIndent ?? '',
        };
      }
      if (!tag.raw.endsWith('/>')) {
        activePastedText = {
          name: tag.name,
          depth: 1,
          textStart,
          order,
          projection,
        };
      } else {
        pastedTextHtmlRanges.push({
          start: textStart,
          end: textStart,
          order,
          projection,
        });
      }
      continue;
    }
    if (isMention && tag.name !== 'span') return null;
    if (tag.raw.length > MAX_OVERSIZED_CLIPBOARD_ATOM_TAG_LENGTH) return null;

    const quoteSeparatorBefore =
      isQuote && paragraphHasContent && clipboardLists.length === 0;
    if (isQuote && !paragraphHasContent && clipboardLists.length === 0) {
      paragraphIsQuoteOnly = true;
      if (paragraphSeparatorIndex !== null) {
        pendingClipboardText[paragraphSeparatorIndex] = '\n\n';
      }
    } else {
      paragraphHasContent = true;
      paragraphIsQuoteOnly = false;
    }

    const attributes = readClipboardTagAttributes(tag);
    const allowed = isMention ? MENTION_CLIPBOARD_ATTRIBUTES : QUOTE_CLIPBOARD_ATTRIBUTES;
    const safeAttributes = [...attributes]
      .filter(([name]) => allowed.has(name))
      .map(([name, value]) => ` ${name}="${escapeClipboardHTMLAttribute(value)}"`)
      .join('');
    if (isMention) {
      const kind = attributes.get('data-kind');
      if (!kind || !CLIPBOARD_MENTION_KINDS.has(kind) || !attributes.get('data-path')) return null;
    } else if (!attributes.has('data-quote-text')) {
      return null;
    }
    if (isMention && pendingInlineQuoteAtomIndex !== null) {
      const quoteRange = atomHtmlTextRanges[pendingInlineQuoteAtomIndex];
      if (quoteRange) quoteRange.quoteSeparatorAfter = true;
      pendingInlineQuoteAtomIndex = null;
    }
    const safeTag = `<span${safeAttributes}></span>`;
    atomBytes += safeTag.length;
    if (!flushClipboardText()) return null;
    const atomIndex = atomTags.length;
    atomTags.push(`<p>${safeTag}</p>`);
    atomHtmlTextRanges.push({
      start: clipboardTextLength,
      end: clipboardTextLength,
      order: alignmentOrder++,
      ...(quoteSeparatorBefore ? { quoteSeparatorBefore: true } : {}),
    });
    if (isQuote && clipboardLists.length === 0) pendingInlineQuoteAtomIndex = atomIndex;
    if (!tag.raw.endsWith('/>')) {
      activeAtom = { name: tag.name, depth: 1, index: atomIndex, textStart: clipboardTextLength };
    }
    if (atomTags.length > MAX_OVERSIZED_CLIPBOARD_ATOMS || atomBytes > MAX_OVERSIZED_CLIPBOARD_ATOM_BYTES) {
      return null;
    }
  }

  if (atomTags.length === 0) return null;
  if (activeAtom) return null;
  if (activePastedText) return null;
  if (clipboardLists.length > openListContextDepth) return null;
  if (!flushClipboardText()) return null;
  const htmlClipboardText = clipboardTextParts.join('');
  let atomSlice: Slice;
  try {
    const container = document.createElement('div');
    container.innerHTML = atomTags.join('');
    atomSlice = ProseMirrorDOMParser.fromSchema(schema).parseSlice(container);
  } catch {
    return null;
  }

  const atoms: ProseMirrorNode[] = [];
  atomSlice.content.descendants((node) => {
    if (node.type.name === 'mentionChip' || node.type.name === 'composerQuote') atoms.push(node);
  });
  if (atoms.length !== atomTags.length) return null;

  const atomProjections: string[] = [];
  const atomProjectionPunctuation: string[] = [];
  for (const [atomIndex, atom] of atoms.entries()) {
    const htmlRange = atomHtmlTextRanges[atomIndex];
    if (!htmlRange) return null;
    const projectionNodes = [atom];
    let punctuation = '';
    if (atom.type.name === 'mentionChip') {
      const nextCodePoint = htmlClipboardText.codePointAt(htmlRange.end);
      if (nextCodePoint !== undefined) {
        const nextCharacter = String.fromCodePoint(nextCodePoint);
        const belongsToFollowingAtom = atomHtmlTextRanges.some(
          (range, candidateIndex) => candidateIndex !== atomIndex && range.start === htmlRange.end,
        );
        if (!belongsToFollowingAtom && /^\p{P}/u.test(nextCharacter)) {
          punctuation = nextCharacter;
          projectionNodes.push(schema.text(punctuation));
        }
      }
    }
    atomProjectionPunctuation.push(punctuation);
    const paragraph = schema.nodes.paragraph?.create(null, Fragment.fromArray(projectionNodes));
    if (!paragraph) return null;
    try {
      const projection = serializeEditorSlice(
        editor,
        new Slice(Fragment.from(paragraph), 0, 0),
        { includeSelectionListContext: false },
      );
      if (!projection) return null;
      atomProjections.push(projection);
    } catch {
      return null;
    }
  }

  // Replace each atom's visible label in the extracted HTML text with its
  // plain-text wire projection. Subsequent offsets then remain aligned even
  // when an atom's display label differs in length from its serialized value.
  const alignedClipboardParts: string[] = [];
  const alignedAtomOffsets: number[] = Array(atoms.length);
  const alignmentEvents = [
    ...atomHtmlTextRanges.map((range, atomIndex) => ({
      ...range,
      // Punctuation is included in the wire projection below; consume its
      // source character here so the following alignment events see it once.
      end: range.end + atomProjectionPunctuation[atomIndex].length,
      kind: 'atom' as const,
      atomIndex,
    })),
    ...pastedTextHtmlRanges.map((range) => ({ ...range, kind: 'pasted-text' as const })),
  ].sort((left, right) => left.start - right.start || left.end - right.end || left.order - right.order);
  let htmlTextCursor = 0;
  let alignedTextLength = 0;
  for (const event of alignmentEvents) {
    const range = event;
    if (!range || range.start < htmlTextCursor || range.end < range.start) return null;
    const precedingText = htmlClipboardText.slice(htmlTextCursor, range.start);
    alignedClipboardParts.push(precedingText);
    alignedTextLength += precedingText.length;
    if (event.kind === 'atom') {
      if (event.quoteSeparatorBefore) {
        alignedClipboardParts.push('\n\n');
        alignedTextLength += 2;
      }
      alignedAtomOffsets[event.atomIndex] = alignedTextLength;
      const projection = atomProjections[event.atomIndex];
      alignedClipboardParts.push(projection);
      alignedTextLength += projection.length;
      if (event.quoteSeparatorAfter) {
        alignedClipboardParts.push('\n\n');
        alignedTextLength += 2;
      }
    } else {
      if (event.projection.kind === 'text') {
        alignedClipboardParts.push(event.projection.text);
        alignedTextLength += event.projection.text.length;
      } else {
        const projectedLength =
          event.projection.textLength + event.projection.lineBreaks * event.projection.continuationIndent.length;
        const projectedText = text.slice(alignedTextLength, alignedTextLength + projectedLength);
        if (projectedText.length !== projectedLength) return null;
        let lineBreakCount = 0;
        for (let index = 0; index < projectedText.length; index += 1) {
          if (projectedText.charCodeAt(index) === 10) lineBreakCount += 1;
        }
        if (lineBreakCount !== event.projection.lineBreaks) return null;
        alignedClipboardParts.push(projectedText);
        alignedTextLength += projectedText.length;
      }
    }
    htmlTextCursor = range.end;
  }
  alignedClipboardParts.push(htmlClipboardText.slice(htmlTextCursor));
  const alignedClipboardText = alignedClipboardParts.join('');
  // Verify the whole document once, then trust these HTML-derived offsets. A
  // per-atom uniqueness scan would revisit the multi-megabyte body up to 256
  // times for an otherwise valid clipboard.
  if (alignedClipboardText !== text) return null;

  const output: ProseMirrorNode[] = [];
  const createPastedTextCard = (value: string): ProseMirrorNode | null => {
    if (!value) return null;
    const nodeType = schema.nodes.pastedTextChip;
    return nodeType ? nodeType.create({ text: value, display: displayForText(value) }) : null;
  };
  let cursor = 0;
  for (const [atomIndex, atom] of atoms.entries()) {
    const projection = atomProjections[atomIndex];
    const atomStart = alignedAtomOffsets[atomIndex];
    if (
      !Number.isInteger(atomStart) ||
      atomStart < cursor ||
      !text.startsWith(projection, atomStart)
    ) return null;

    let textEnd = atomStart;
    let nextCursor = atomStart + projection.length;
    if (atom.type.name === 'composerQuote') {
      // A standalone quote serializes as a separate block. Those separators are
      // supplied by the serializer when the atom is reconstructed below.
      if (textEnd >= cursor + 2 && text.slice(textEnd - 2, textEnd) === '\n\n') textEnd -= 2;
      if (text.slice(nextCursor, nextCursor + 2) === '\n\n') nextCursor += 2;
    }
    const textPart = text.slice(cursor, textEnd);
    if (textPart) {
      const card = createPastedTextCard(textPart);
      if (!card) return null;
      output.push(card);
    }
    output.push(atom);
    if (atomProjectionPunctuation[atomIndex]) {
      output.push(schema.text(atomProjectionPunctuation[atomIndex]));
    }
    cursor = nextCursor;
  }

  const tail = text.slice(cursor);
  if (tail) {
    const card = createPastedTextCard(tail);
    if (!card) return null;
    output.push(card);
  }

  if (!output.some((node) => node.type.name === 'pastedTextChip')) return null;
  const paragraph = schema.nodes.paragraph?.create(null, Fragment.fromArray(output));
  if (!paragraph) return null;
  const candidate = new Slice(Fragment.from(paragraph), 0, 0);
  if (
    serializeEditorSlice(editor, candidate, { includeSelectionListContext: false }) !== text
  )
    return null;
  // The paragraph is only a serialization context. Keep its contents open so
  // the paste joins an existing paragraph at the caret like a pasted inline
  // chip, rather than splitting the surrounding paragraph into blocks.
  return new Slice(candidate.content, 1, 1);
}

function handleOversizedPastedTextChipClipboard(
  view: EditorView,
  event: ClipboardEvent,
  deleteSelection: boolean,
  allowDeleteSelection = true,
): boolean {
  const { selection } = view.state;
  if (selection.empty) return false;
  const slice = selection.content();
  let containsOversizedPastedText = false;
  slice.content.descendants((node) => {
    if (
      node.type.name === 'pastedTextChip' &&
      (node.attrs as PastedTextChipAttrs).text.length > LONG_PASTE_MAX_CHARS
    ) {
      containsOversizedPastedText = true;
      return false;
    }
    return !containsOversizedPastedText;
  });
  if (!containsOversizedPastedText) return false;
  const clipboard = event.clipboardData;
  if (!clipboard) return false;

  // Keep the bounded Cindy representation for an internal round trip while
  // exposing only the lossless plain flavor to external rich-text targets.
  const serialized = view.serializeForClipboard(slice);
  event.preventDefault();
  clipboard.clearData('text/html');
  clipboard.setData(CINDY_COMPOSER_CLIPBOARD_MIME, serialized.dom.innerHTML);
  clipboard.setData('text/plain', serialized.text);
  if (deleteSelection && allowDeleteSelection) {
    view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
  }
  return true;
}

function handleOversizedPastedTextChipDrag(view: EditorView, event: DragEvent): boolean {
  const transfer = event.dataTransfer;
  const target = event.target;
  if (!transfer || !(target instanceof Element)) return false;

  let slice: Slice | null = null;
  let nodeSelection: NodeSelection | null = null;
  if (!view.state.selection.empty) {
    const selected = view.state.selection.content();
    let containsOversizedChip = false;
    selected.content.descendants((node) => {
      if (node.type.name === 'pastedTextChip' &&
          (node.attrs as PastedTextChipAttrs).text.length > LONG_PASTE_MAX_CHARS) {
        containsOversizedChip = true;
        return false;
      }
      return !containsOversizedChip;
    });
    if (containsOversizedChip) slice = selected;
  }

  if (!slice) {
    const chip = target.closest<HTMLElement>('[data-pasted-text-chip]');
    if (!chip) return false;
    let nodePosition: number | null = null;
    view.state.doc.descendants((node, position) => {
      if (node.type.name !== 'pastedTextChip' ||
          (node.attrs as PastedTextChipAttrs).text.length <= LONG_PASTE_MAX_CHARS) return;
      const nodeDOM = view.nodeDOM(position);
      if (nodeDOM === chip || (nodeDOM instanceof HTMLElement && chip.contains(nodeDOM))) {
        nodePosition = position;
        return false;
      }
      return true;
    });
    if (nodePosition === null) return false;
    nodeSelection = NodeSelection.create(view.state.doc, nodePosition);
    slice = nodeSelection.content();
  }

  const serialized = view.serializeForClipboard(slice);
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const copyModifier = isMac ? event.altKey : event.ctrlKey;
  transfer.clearData();
  transfer.setData(CINDY_COMPOSER_CLIPBOARD_MIME, serialized.dom.innerHTML);
  transfer.setData('text/plain', serialized.text);
  transfer.effectAllowed = 'copyMove';
  view.dragging = { slice: serialized.slice, move: !copyModifier };
  return true;
}

export function ChatInput({
  sessionModelPickRef,
  modelPickerRequest,
  onModelPickerRequestConsumed,
  onSend,
  onComposerTyping,
  onComposerVoiceBusyChange,
  onComposerVoiceDetached,
  sessionId,
  runtimeAgentKind,
  runtimeEffective,
  runtimePending,
  allowBaselineRecovery = false,
  allowManagedSourceSwitch = false,
  silentSwitchTarget,
  sessionOrcaRole,
  sessionOrcaRemoteWorker,
  initialWorkingDir,
  remoteHostId,
  sshCodexCatalogOverride,
  deviceLinkDeviceId: _deviceLinkDeviceId,
  deviceLinkDeviceName = null,
  agentDeviceId: _agentDeviceId,
  agentDeviceName = null,
  remoteAgentDevices,
  catalogHostDeviceId,
  modelMemoryOverride,
  initialModel,
  draftModelPending,
  modelChangeCue = 0,
  initialEffort,
  baselineEffort,
  initialProviderId,
  initialPermissionMode,
  planModeEnabled = false,
  onPlanModeChange,
  pluginSkillSetup,
  fastMode = false,
  onFastModeChange,
  onWorkingDirChange,
  disabled: disabledProp,
  sendBlocked = false,
  draftModelStatus,
  draftModelUnavailable,
  preserveDraftModel = false,
  settingsLocked: settingsLockedProp = false,
  manualCompacting = false,
  isStreaming = false,
  isAgentBusy,
  onStop,
  onBeforeVoiceInputStart,
  onStartVoiceConversation,
  voiceConversationDisabled = false,
  voiceConversationDisabledReason,
  voiceConversationActive = false,
  pendingQueue,
  queuePaused = false,
  queueEditingClientId = null,
  onQueueEditSubmit,
  onQueueEditCancel,
  onQueueSteer,
  steeringQueueClientIds = [],
  messages,
  completedReplyRevision,
  placeholder,
  previewPrompt,
  onMutationLockChange,
  folderPickerOpen,
  onFolderPickerOpenChange,
  showFolderPicker = true,
  leftOfFolderPicker,
  onModelDidChange,
  onEffortDidChange,
  onPermissionModeDidChange,
  onProviderDidChange,
  attachmentState,
  paletteMaxHeight,
  externalDragOver = false,
  onComposerDropHandled,
  vendorKey,
  draftKey,
  disableAutofocus = false,
  focusOnStorageKeyChange = false,
  focusRequest,
  shortcutFocusKey,
  ownsHardwareComposerActions = true,
  extraDirs,
  writableDirs,
  writableGrantScope,
  onWritableDirsChange,
  onWritableDirRemove,
  onOpenProjectSettings,
  onExtraDirsChange,
  onNewGoal,
  rememberedEffortByModel,
  onRememberedEffortChange,
  compactToolbar = false,
  narrowToolbar = false,
  hideRuntimeControls = false,
  showBuddyNewHint = false,
  buddy,
  denseToolbar = false,
  visualVariant = 'default',
  middleToolbarSlot,
  compactMiddleToolbarSlot,
  topSlot,
  composerHeaderTarget,
  collaboration,
  botMentions = [],
  onUnifiedDraftSelect,
  pluginModels,
  modelGroups,
  readModelGroupDevices,
  pluginEngines,
  pluginEngineSession,
  selectedFavoriteUid = null,
}: ChatInputProps) {
  // 插件引擎(草稿里选中的，或任务本身运行在插件引擎上)：内置 Harness 的模型来源、深度、Fast、
  // 计划模式与切换都不适用(docs/plans/acp-plugin-bridge.md)。下面只在这几处分支。
  const pluginEngineActive = !!pluginEngineSession || (!sessionId && !!pluginEngines?.active);
  const pluginEnginePermissionModes = useMemo(() => {
    if (pluginEngineSession) return pluginEngineSession.engine?.permissionModes ?? PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES;
    const active = !sessionId ? pluginEngines?.active : null;
    if (!active) return undefined;
    // 同一个插件可以装在几台电脑上：按「引擎 + 所在电脑」找，不拿本机的同名引擎顶替另一台的。
    return pluginEngines?.engines.find((engine) => isSamePluginEngineChoice(engine, active))?.permissionModes
      ?? PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES;
  }, [pluginEngineSession, pluginEngines, sessionId]);
  // Keep the composer fully editable during a voice call so the user can type,
  // attach files, and send/queue/steer messages normally alongside voice.
  const disabled = Boolean(disabledProp);
  const runtimeControlsDisabled = disabled;
  // device-link 远程会话:null = 已确认本地会话,undefined = 所有权尚未解析,string = 远程会话。
  // 预测守卫用原始值区分 null vs undefined,下游通路继续用 ?? undefined 归一化。
  const deviceLinkDeviceId = _deviceLinkDeviceId;
  const taskEngine = runtimeAgentKind ?? runtimeEffective?.agentKind;
  const usesDeferredCredentialCommit = taskEngine === 'claude-code' || taskEngine === 'codex';
  const credentialFailureKey = useCallback((failure: {
    reason: 'apply-failed' | 'rollback-failed';
    previousSettingsRetained?: boolean;
  }) => usesDeferredCredentialCommit && failure.reason === 'apply-failed' && failure.previousSettingsRetained === true
      ? 'newChat.chatInput.credentialSwitchKeptSettings'
      : 'newChat.chatInput.credentialSwitchFailed',
  [usesDeferredCredentialCommit]);

  const sharedGuest = isSharedTaskPeer(deviceLinkDeviceId ?? '');
  // The host owns model, Agent and reasoning settings; guests can still send input.
  const settingsLocked = settingsLockedProp || sharedGuest;
  const selfDeviceId = useOptionalAuthDeviceId();
  /**
   * 远程控制的被控电脑上的任务(已建任务,或建到被控电脑的新任务草稿),Agent 同样可以在第三台电脑
   * 运行(与手机同一套)。调用方只在被控电脑支持时才传 remoteAgentDevices;SSH 任务与共享任务访客
   * 不走这条。已建任务里 Agent 现在或挂着的位置是本机读不到目录的地方(本机没收到的分享 / 本机
   * 自己)时,维持原有的被控电脑列表;草稿的落点只会是 remoteAgentDevices 里的电脑。分享只有在
   * 调用方确认本机也收到、放进了 remoteAgentDevices 时才算读得到。
   */
  const deviceLinkAgentLocation =
    !!deviceLinkDeviceId &&
    !remoteHostId &&
    !sharedGuest &&
    remoteAgentDevices !== undefined &&
    (!sessionId || !!catalogHostDeviceId ||
      controlledTaskAgentLocationReadable({
        agentDeviceId: _agentDeviceId,
        pendingAgentDeviceId: makerChatStore.getAgentSwitchIntent(sessionId)?.agentDeviceId,
        selfDeviceId,
        readableShareIds: new Set(remoteAgentDevices.map((device) => device.deviceId)),
      }));
  /** 这个任务的 Agent 位置由本机呈现与切换:本机任务,或上面那种被控电脑上的任务。 */
  const agentLocationAware = !deviceLinkDeviceId || deviceLinkAgentLocation;
  /** Agent 在另一台电脑运行(null = 任务所在电脑);只影响模型目录来源。 */
  const agentDeviceId = agentLocationAware ? (_agentDeviceId ?? null) : null;
  /**
   * 已建任务选了换电脑、下一条消息才生效时(意图带位置):模型目录、选中态与 trigger 都按意图里的
   * 电脑显示。undefined = 没有换位置的意图。
   */
  const intentAgentDeviceId =
    sessionId && agentLocationAware && !remoteHostId
      // 切到插件引擎时 Agent 回到任务所在电脑，意图带 null，同样按它显示。
      ? makerChatStore.getAgentSwitchIntent(sessionId)?.agentDeviceId
      : undefined;
  /** 下一条消息时 Agent 所在的电脑(null = 任务所在电脑)。 */
  const effectiveAgentDeviceId =
    intentAgentDeviceId !== undefined ? intentAgentDeviceId : agentDeviceId;
  /** 有过 Agent 回复:供应商组已为这个任务选好电脑(provider-groups.md §6)。 */
  const taskStarted = useMemo(
    () => !!sessionId && (messages ?? []).some((message) => message.role === 'assistant'),
    [sessionId, messages],
  );
  /** 模型目录所在的电脑:Agent 在另一台电脑运行时是那台;否则远程任务在被控电脑,本机任务在本机。 */
  const catalogDeviceId = modelCatalogKey(effectiveAgentDeviceId ?? deviceLinkDeviceId ?? undefined, catalogHostDeviceId);
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { preference: composerSendShortcutPreference } = useComposerSendShortcutPreference();
  const [vimModeEnabled] = useVimModeEnabled();
  const [composerVimState, setComposerVimState] = useState<ComposerVimSnapshot>({
    enabled: vimModeEnabled,
    mode: 'insert',
    pendingKeys: '',
  });
  const onComposerVimStateChangeRef = useRef(setComposerVimState);
  onComposerVimStateChangeRef.current = setComposerVimState;
  const { preference: followUpBehavior, setPreference: setFollowUpBehavior } =
    useComposerFollowUpPreference();
  // 发送键上的投递提示指向「另一种方式」时为 true,发送键图标随之变化。
  const [alternateSendPreview, setAlternateSendPreview] = useState(false);
  // ── 推荐提示词 ────────────────────────────────────────────────────
  // 设置开关:通过 shared hook 订阅,与 TipsSection 同源,切换后立即生效。
  const { enabled: recommendationEnabled } = usePromptRecommendationPreference();
  // 推荐状态按 sessionId 存在组件外：切换 session 时同步读取各自条目，后台完成与
  // 分屏也共享同一份结果；App 重启后自然清空，不把一次性推荐持久化成业务真相。
  const recommendation = usePromptRecommendation(sessionId);
  // 推荐词渲染成一层 overlay 盖在编辑器上(原生 placeholder 由 CSS 隐藏)——
  // Tiptap Placeholder 的文本在 extension 创建时定型,运行期改不动,所以不走它。
  const matchesCompletedReply = completedReplyRevision === undefined || completedReplyRevision === recommendation?.revision;
  const recommendedPrompt = matchesCompletedReply && recommendation?.phase === 'ready' ? recommendation.prompt : null;
  // handleKeyDown 是稳定闭包,读不到本轮 render,走 ref 取当前 session 的值。
  const recommendedPromptRef = useRef<string | null>(null);
  recommendedPromptRef.current = recommendedPrompt;
  const recommendationRef = useRef(recommendation);
  recommendationRef.current = recommendation;
  const showRecommendationRef = useRef(false);
  // 首页建议预览遮住正文期间的输入闸门(键盘与硬件动作共用,见 showPromptPreview);
  // handleKeyDown 与硬件动作订阅都是稳定闭包,经 ref 读当前值。
  const promptPreviewInputGuardRef = useRef<() => boolean>(() => false);
  const acceptPromptRecommendationRef = useRef<() => boolean>(() => false);
  // 编辑器配置只创建一次，按键回调读最新的父组件回调。
  const onComposerTypingRef = useRef(onComposerTyping);
  onComposerTypingRef.current = onComposerTyping;
  // session 切换时 ChatInput/Editor 会复用；推荐资格必须等目标草稿完成水合后再判断。
  const [composerHydrationGeneration, setComposerHydrationGeneration] = useState(0);
  // 完整输入框空判断:不仅检查 ProseMirror 文档是否为空,还检查附件、浏览器评论和语音稿。
  // 避免在用户放好了附件/评论/语音稿但正文为空时,仍发起付费的 predictNextPrompt 调用。
  const voiceDraftTextRef = useRef('');
  const voiceBusyOnCurrentComposerRef = useRef(false);
  const composerFullyEmptyRef = useRef<() => boolean>(() => true);
  composerFullyEmptyRef.current = () => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) return false;
    return (
      composerDocIsEmpty(ed.state.doc) &&
      latestAttachmentsRef.current.length === 0 &&
      browserCommentsRef.current.length === 0 &&
      voiceDraftTextRef.current.length === 0
    );
  };
  const resolvedPlaceholder = placeholder ?? t('newChat.chatInput.defaultPlaceholder');
  const steerShortcutLabel = useMemo(
    () => (window.electronAPI?.platform === 'darwin' ? '⌘↵' : 'Ctrl+Enter'),
    [],
  );
  // Storage key for composerDraftStore. Defaults to sessionId so existing
  // call sites keep working unchanged; NewMakerDraftRoute passes an explicit
  // sentinel to keep the transient draft alive across sidebar switches.
  const storageKey = draftKey ?? sessionId;
  const composerActionSessionId = sessionId && storageKey === sessionId && deviceLinkDeviceId === null &&
    !remoteHostId && !sharedGuest && !getSessionDeviceId(sessionId) ? sessionId : null;
  const pluginUiCandidates = usePluginUiComposerCandidates(composerActionSessionId !== null);
  const composerRegionVisible = usePluginUiRegions().composer;
  const hasPluginToolbar = pluginUiCandidates.toolbar;
  const [pluginCompletionResult, setPluginCompletionResult] = useState<PluginUiCompletionResult | null>(null);
  const pluginCompletionKeyRef = useRef('');
  const pluginCompletionAuthority = useMemo(() => pluginUiCandidates.completion.length ? crypto.randomUUID() : '', [pluginUiCandidates.completion]);
  // perf/session-switch 探针(见文件头 perfLog 注释):按 storageKey 换代计一次
  // render 起点,layout effect 里量到 commit 完成;覆盖"remount"与"复用组件仅换
  // key"两种切换形态。纯诊断:所有测量走 import.meta.env.DEV,生产构建里 body
  // 被 dead-code 消除(hooks 本身按 rules-of-hooks 保持无条件调用,残留可忽略)。
  const perfCommitKeyRef = useRef<string | null>(null);
  const perfCommitStartRef = useRef(0);
  const perfCommitKey = storageKey ?? 'null';
  if (import.meta.env.DEV && perfCommitKeyRef.current !== perfCommitKey) {
    perfCommitKeyRef.current = perfCommitKey;
    perfCommitStartRef.current = performance.now();
  }
  useLayoutEffect(() => {
    if (!import.meta.env.DEV) return;
    const durMs = performance.now() - perfCommitStartRef.current;
    if (durMs >= 30) {
      perfLog.debug(`chat-input:commit key=${perfCommitKey} dur=${Math.round(durMs)}ms`);
    }
  }, [perfCommitKey]);
  // composer 「+」菜单 → 新建目标弹窗开关(仅会话中可用)。
  const [newGoalOpen, setNewGoalOpen] = useState(false);
  // 点「新建目标」时把输入框当前文字带进弹窗作默认目标内容。
  const [newGoalInitial, setNewGoalInitial] = useState('');
  // 会话内「新建目标」对本机与 device-link 远程会话都开放:远程会话的 setGoal / 状态
  // 订阅经 goalApiFor / subscribeGoalStatusChanged 隧道到被控端 goal-host(目标随会话
  // 在被控端自主续跑)。历史上 device-link 曾被排除(reviewer #354,当时无隧道路由)。
  const inSessionGoalEnabled = !!sessionId && !sharedGuest;
  // 无参 `/goal` 命令 → 等同点「新建目标」:main 广播 goalAction:'open-dialog',
  // 这里按 sessionId 过滤后打开本会话的弹窗(命令侧已确保有 session)。
  useEffect(() => {
    if (!sessionId) return;
    return window.electronAPI.maker.onDesktopCommandTriggered((payload) => {
      if (
        payload.command === 'goal' &&
        payload.goalAction === 'open-dialog' &&
        payload.sessionId === sessionId
      ) {
        setNewGoalOpen(true);
      }
    });
  }, [sessionId]);
  // 延迟凭证切换(set-model 时会话在跑,登记 pending)在 turn 结束兑现 → 会话内轻提示,
  // 让用户确知"来源切换已生效"(对应 deferred toast 的收尾,消除切没切成的不确定感)。
  useEffect(() => {
    if (!sessionId) return;
    return window.electronAPI.maker.onSessionCredentialSwitchApplied((payload) => {
      if (payload.sessionId !== sessionId) return;
      if (deviceLinkDeviceId || getSessionDeviceId(sessionId)) return;
      toast.success(t('newChat.chatInput.credentialSwitchApplied'), { duration: 3000 });
    });
  }, [deviceLinkDeviceId, sessionId, t]);
  useEffect(() => {
    if (!sessionId) return;
    return window.electronAPI.maker.onSessionCredentialSwitchFailed((payload) => {
      if (payload.sessionId !== sessionId) return;
      if (deviceLinkDeviceId || getSessionDeviceId(sessionId)) return;
      toast.error(t(credentialFailureKey(payload)), { duration: 6000 });
    });
  }, [credentialFailureKey, deviceLinkDeviceId, sessionId, t]);
  useEffect(() => {
    if (!sessionId) return;
    return subscribeRemoteCredentialSwitchOutcome(sessionId, deviceLinkDeviceId ?? undefined, (outcome) => {
      if (outcome.kind === 'applied') {
        toast.success(t('newChat.chatInput.credentialSwitchApplied'), { duration: 3000 });
      } else {
        toast.error(t(credentialFailureKey(outcome)), { duration: 6000 });
      }
    });
  }, [credentialFailureKey, deviceLinkDeviceId, sessionId, t]);
  // F-QUEUE-1 — preserve prior semantics
  const showStopButton = isAgentBusy ?? isStreaming;
  const { confirm: confirmDialog } = useConfirmDialog();

  // ── ESC / history ref bridges for Tiptap handleKeyDown ────────────
  // Tiptap editorProps can't read React state, so we use refs.
  const voiceInputHandleUndoKeyDownRef = useRef<((event: KeyboardEvent) => boolean) | null>(null);
  const onStopRef = useRef(onStop);
  onStopRef.current = onStop;
  const handleStop = useCallback(() => {
    onStop?.();
  }, [onStop]);
  const showStopButtonRef = useRef(showStopButton);
  showStopButtonRef.current = showStopButton;
  const visibleQueueHead = pendingQueue?.find((item) => !isHiddenPendingQueueClientId(item.clientId));
  const hasPausedQueue = Boolean(visibleQueueHead && (queuePaused || visibleQueueHead.held === true));
  const hasPausedQueueRef = useRef(hasPausedQueue);
  hasPausedQueueRef.current = hasPausedQueue;
  // Running turns require engine same-turn steer support (`onQueueSteer`), whereas
  // an idle paused queue jumps ahead as a normal turn regardless of same-turn steer.
  const deliveryChoiceContext = showStopButton || hasPausedQueue;
  const canSteerInCurrentContext = showStopButton ? Boolean(onQueueSteer) : hasPausedQueue;
  const runningDeliveryMode: MessageDeliveryMode = canSteerInCurrentContext ? followUpBehavior : 'queue';
  const alternateDeliveryMode: MessageDeliveryMode = runningDeliveryMode === 'steer' ? 'queue' : 'steer';
  // The same surfaces offer both modes for one message: with Enter as the send key,
  // modifier+Enter (and modifier+click) sends it the other way. Key handlers read the ref.
  const canSteerRunningTurnRef = useRef(canSteerInCurrentContext);
  canSteerRunningTurnRef.current = canSteerInCurrentContext;
  // What a click or the configured submit command sends: the follow-up default
  // while a turn runs or the queue is paused, an ordinary send otherwise.
  const defaultDeliveryMode: MessageDeliveryMode = deliveryChoiceContext ? runningDeliveryMode : 'queue';

  // turnGen 继续作为 renderer 侧请求代次；跨 session / 新 turn 的真实归属由
  // promptRecommendationStore 的 sessionId + completion revision + requestSeq 保证。
  const turnGenRef = useRef(0);
  const prevShowStopRender = useRef(false);
  const prevSessionIdRef = useRef(sessionId);
  if (prevSessionIdRef.current !== sessionId) {
    prevSessionIdRef.current = sessionId;
    turnGenRef.current += 1;
    prevShowStopRender.current = false;
    // stable key handler 在下一次 render 前也不能接受上一 session 的推荐。
    showRecommendationRef.current = false;
  }
  useLayoutEffect(() => {
    const turnStarting = showStopButton && !prevShowStopRender.current;
    prevShowStopRender.current = showStopButton;
    if (turnStarting) {
      turnGenRef.current += 1;
      showRecommendationRef.current = false;
      // The session store owns turn invalidation. A mounted/reused composer can
      // see a delayed busy projection; treating it as explicit consumption would
      // erase B's buffered completion before the streams converge.
    }
  });
  useEffect(() => {
    if (!recommendationEnabled && sessionId) {
      showRecommendationRef.current = false;
      dismissPromptRecommendation(sessionId);
    }
  }, [recommendationEnabled, sessionId]);

  const hasPredictionMessages = (messages?.length ?? 0) > 0;
  const queueEditingClientIdRef = useRef(queueEditingClientId);
  queueEditingClientIdRef.current = queueEditingClientId;
  const onQueueEditCancelRef = useRef(onQueueEditCancel);
  onQueueEditCancelRef.current = onQueueEditCancel;
  const queueEditCancelAllowedRef = useRef(true);
  const mergedCardRef = useRef<HTMLDivElement | null>(null);
  const paletteAnchorRef = useRef<HTMLDivElement | null>(null);
  // ── 工具行宽度自适应 ────────────────────────────────────────────────
  // 测 input card（mergedCardRef）实际宽度，窄宽时自动收紧工具行。主会话被右栏
  // 拖宽压窄时据此折叠，行为对齐 doc rail（doc rail 仍按 denseToolbar 强制收紧，
  // 二者取 OR）。窗口连续 resize 时只在跨越离散断点后更新 React；同一档位内的
  // 逐像素变化完全交给 CSS 布局，不再重渲染整棵 ChatInput。
  const [toolbarWidthMode, setToolbarWidthMode] = useState<ToolbarWidthMode>('unmeasured');
  useLayoutEffect(() => {
    const el = mergedCardRef.current;
    if (!el) return;
    const update = () => {
      const nextMode = resolveToolbarWidthMode(el.clientWidth);
      setToolbarWidthMode((currentMode) => (currentMode === nextMode ? currentMode : nextMode));
    };
    update();
    let rafId: number | null = null;
    const scheduleUpdate = () => {
      if (typeof requestAnimationFrame === 'undefined') {
        update();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        update();
      });
    };
    const ro = new ResizeObserver(scheduleUpdate);
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);
  const toolbarWidthMeasured = toolbarWidthMode !== 'unmeasured';
  const autoNarrowToolbar =
    toolbarWidthMode === 'narrow' ||
    toolbarWidthMode === 'dense' ||
    toolbarWidthMode === 'compact' ||
    toolbarWidthMode === 'ultra' ||
    toolbarWidthMode === 'tight';
  const autoDenseToolbar =
    toolbarWidthMode === 'dense' || toolbarWidthMode === 'compact' || toolbarWidthMode === 'ultra' || toolbarWidthMode === 'tight';
  const autoCompactToolbar = toolbarWidthMode === 'compact' || toolbarWidthMode === 'ultra' || toolbarWidthMode === 'tight';
  const effectiveDenseToolbar = denseToolbar || autoDenseToolbar;
  const effectiveCompactToolbar = compactToolbar || autoCompactToolbar;

  // ── User message history for ↑/↓ navigation ──────────────────────
  const userHistoryRef = useRef<ComposerHistoryEntry[]>([]);
  userHistoryRef.current = deriveStableComposerHistory(messages, userHistoryRef.current);
  const historyIndexRef = useRef(-1); // -1 = current draft (not browsing)
  const draftRef = useRef<JSONContent | null>(null); // saves draft doc JSON when user starts browsing (preserves marks)
  const hydratedHistoryDocumentRef = useRef<ProseMirrorNode | null>(null);

  // ── composer-draft-per-session ─────────────────────────────────────
  // When the parent switches `sessionId`, a `useEffect` below restores the
  // saved Tiptap doc (if any) into the editor. Tiptap's `setContent` fires
  // `onUpdate`, which would re-save the just-restored content into the
  // store and (if it ran during a different session change) potentially
  // race. This ref short-circuits `onUpdate`'s save side-effect during
  // restore so the user-typing path stays the only writer.
  const isRestoringRef = useRef(false);
  // Track which storageKey the *editor's* current content belongs to.
  // Compared with the prop `storageKey` inside the restore effect so we
  // don't re-restore on every render — only when the prop actually changes.
  const editorStorageKeyRef = useRef<string | undefined>(storageKey);
  // Stable ref so the Tiptap `onUpdate` closure (created once at useEditor
  // time) always reads the key that the editor content currently belongs to.
  // During voice-input session switches this can intentionally lag behind the
  // prop `storageKey` until the old stop/refine/send transaction is complete.
  const storageKeyForDraftRef = useRef<string | undefined>(storageKey);
  // The editor owns both a raw storageKey and the data-owner generation that
  // qualified it. Stale effects must never reinterpret an old editor as the
  // newly published owner just because the raw session id is unchanged.
  const editorDataOwnerRef = useRef(getDataOwnerGeneration());
  // composer-draft-mount-race 修复 (issue #40):Tiptap 的 useEditor 在 mount 期间
  // 会因为我们挂的 decoration 扩展 (CjkPunctDecoration / VoiceInputDraftDecoration)
  // 触发一次 onUpdate,这次 onUpdate 跑在 React 的 useEffect 之前(早 4ms 量级),
  // 拿到的是 editor 的初始空 doc,会把 composerDraftStore 里已有的真实草稿
  // 覆盖成空文档。等 storageKey-effect 跑 hydration 时,store 已经被刷成空了,
  // setContent 自然只能恢复空。
  //
  // 同 feature 内复用同一个 ChatInput 实例的路径(`/cc-agent/A` → `/cc-agent/B`)
  // 不会触发,因为没有 mount;Orca / FadeSwitcher 重挂 / 跨 feature 切换才会踩到。
  //
  // 修法:onUpdate 在 hydration effect 至少跑一次之前直接 return,不写 store。
  // hydration effect 在结尾会把这个 ref 翻成 true,真正用户按键路径不受影响。
  const hasHydratedRef = useRef(false);

  // ── File attachments (F-FI-1) ──
  // 由调用方持有(必传 attachmentState),ChatInput 内部不再 fallback 一份
  // useAttachments,避免:
  //   1. 与父级共享同一 composerDraftStore slot 的 race(切回 A 附件丢失)
  //   2. 1×useState + 4×useRef + 6×useCallback + 1×useEffect 的死分配
  const {
    attachments,
    hasAttachments,
    addFiles,
    addClipboardImage,
    rejections,
    dismissRejection,
    addFolderPath,
    pendingFoldersVersion,
    consumePendingFolders,
    pendingFileMentionsVersion,
    consumePendingFileMentions,
    removeFile,
    updateFile,
    discardFiles,
    restoreFiles,
    clearFiles,
  } = attachmentState;
  const latestAttachmentsRef = useRef(attachments);
  latestAttachmentsRef.current = attachments;
  // browser-comment-chip:内置浏览器页面评论(结构化,不进草稿文本),渲染为
  // 「N 条注释」胶囊,发送时序列化 + 截图并入 filesToSend。
  const [browserComments, setBrowserComments] = useState<BrowserCommentDraftItem[]>([]);
  const browserCommentsRef = useRef<BrowserCommentDraftItem[]>(browserComments);
  browserCommentsRef.current = browserComments;

  // Ref bridge for Tiptap handlePaste — editorProps can't read React
  // state directly, so we expose attachment writers via stable refs.
  const addClipboardImageRef = useRef(addClipboardImage);
  addClipboardImageRef.current = addClipboardImage;
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  const addFolderPathRef = useRef(addFolderPath);
  addFolderPathRef.current = addFolderPath;
  const localAttachmentPickerEnabled = canUseLocalAttachmentPicker({
    sessionId,
    runtimeAgentKind,
    remoteHostId,
    deviceLinkDeviceId,
  });
  const suggestionFileInputRef = useRef<HTMLInputElement>(null);

  // ── 「+」合成打开统一建议面板(Codex 模式)────────────────────────────
  // state 在 at-panel 区声明;editor 回调(render gate / blur)先于 state 声明
  // 创建,通过 ref 读最新锚点。锚点 = 打开面板那一刻的光标位,query = 锚点→光标
  // 纯文本(deriveSyntheticAtQuery)。
  const syntheticAtAnchorRef = useRef<number | null>(null);
  // synthetic query 的真实替换终点跟随 ProseMirror transaction mapping；它与
  // 当前光标位置分离，因此光标移回 query 中间时仍能删除完整 filter，同时不会
  // 吞掉「+」激活前就存在于锚点后的连续文本。
  const syntheticAtRangeEndRef = useRef<number | null>(null);
  const [syntheticAtAnchor, setSyntheticAtAnchorState] = useState<number | null>(null);
  // 合成「+」面板自带搜索框（「+」面板浮在输入框上方、盖住了输入框,在看不见的
  // 输入框里盲打是死路）。面板形态下查询词只认这个框。
  const [atPanelSearch, setAtPanelSearch] = useState('');
  // 「+」面板当前显示「添加目录」二级页(只在面板打开期间有效，面板一关就复位)。
  const [addDirViewOpen, setAddDirViewOpen] = useState(false);
  const openAddDirectoryViewRef = useRef<() => void>(() => {});
  const setSyntheticAtAnchor = useCallback((next: number | null) => {
    const previous = syntheticAtAnchorRef.current;
    syntheticAtAnchorRef.current = next;
    if (next === null) {
      syntheticAtRangeEndRef.current = null;
      // 面板一关,搜索词清空(下次打开从空查询开始)。
      setAtPanelSearch('');
    } else if (previous !== next || syntheticAtRangeEndRef.current === null) {
      syntheticAtRangeEndRef.current = next;
    }
    setSyntheticAtAnchorState(next);
  }, []);
  // render gate 的 trigger 快照:typed 触发优先;合成激活期间以 pseudo-at 快照
  // 参与 diff,保证「+」打开后继续打字仍能触发 React 刷新(否则 gate 会把
  // trigger:none 的普通输入吞掉,面板不过滤)。锚点失效时返回哨兵 query,
  // 放行一次刷新让清锚点 effect 跑掉。
  const slashBuddyNameRef = useRef(buddy?.name);
  slashBuddyNameRef.current = buddy?.name;
  const composerTriggerSnapshotOf = (ed: Editor): TriggerState => {
    const typed = detectTrigger(ed.state, slashBuddyNameRef.current);
    if (typed.kind !== 'none') return typed;
    const anchor = syntheticAtAnchorRef.current;
    if (anchor != null) {
      const rangeEnd = syntheticAtRangeEndRef.current;
      const q = rangeEnd == null ? null : deriveSyntheticAtQuery(ed, anchor, rangeEnd);
      return { kind: 'at', query: q ?? '__synthetic_invalid__', from: anchor };
    }
    return typed;
  };

  const [isDragOver, setIsDragOver] = useState(false);
  const dragCounterRef = useRef(0);
  const composerMentionDragActiveRef = useRef(false);
  const suppressListNormalizationRef = useRef(false);
  const listPromotionQueuedRef = useRef(false);
  const lastComposerSelectionFromRef = useRef<number | null>(null);
  const internalMentionDragActiveRef = useRef(false);
  const [workingDir, setWorkingDir] = useState<string | null>(initialWorkingDir ?? null);
  const [internalFolderOpen, setInternalFolderOpen] = useState(false);

  // Ref bridge for Tiptap handlePaste(粘贴管线):editorProps 闭包只建一次,
  // 读不到最新 state / props / t——粘贴时的 workdir(路径识别范围)、会话来源
  // (stat 路由)、当前语言(pasted chip 文案)全部经 ref 取现值。
  const workingDirRef = useRef<string | null>(workingDir);
  workingDirRef.current = workingDir;
  const remoteHostIdRef = useRef<string | null | undefined>(remoteHostId);
  remoteHostIdRef.current = remoteHostId;
  const deviceLinkDeviceIdRef = useRef<string | null | undefined>(deviceLinkDeviceId);
  deviceLinkDeviceIdRef.current = deviceLinkDeviceId;
  // Every restored draft drops retired capability atoms while preserving its content.
  const normalizeRestoredComposerDraft = (
    draftText: JSONContent | null | undefined,
  ): JSONContent | null => draftText ? normalizeComposerDocumentJSON(draftText) : null;
  const tRef = useRef(t);
  tRef.current = t;
  // 长文本粘贴 chip 的点击编辑目标。保存时用 nodePos + originalText 双重校验，
  // 防止弹窗打开期间草稿 / 会话替换后误改同位置上的其它节点。
  const [pastedTextEditTarget, setPastedTextEditTarget] = useState<{
    nodePos: number;
    originalText: string;
  } | null>(null);

  // ── Model / effort / permission — Single Source of Truth ────────────
  // model-selector-xhigh-ui-stale fix (2026-04-21): the previous design held
  // local override state (`localModel/localEffort/localPermissionMode`) that
  // was set inside the `handleXxxChange` callbacks AFTER `await` boundaries.
  // That created two parallel state tracks (local override vs. props derived
  // from `session?.xxx`); when the user clicked a new effort, the local
  // override updated, but the parent's `session.effort` did not refresh
  // until ChatInput unmounted/remounted (e.g. via session route navigation).
  // The visible result was: button text stayed stale on "Medium"
  // even though the user just picked "XHigh".
  //
  // Fix: derive directly from props every render; let the parent own the
  // truth. Each handler calls a `onXxxDidChange` callback so the parent can
  // refresh `serverSession` (the same mechanism `handleModelDidChange`
  // already uses). One render cycle later, props arrive and UI updates.
  // device-link 远程切换:in-flight 乐观快照(仅远程分支写入)。远程会话的 model/effort 没有本地
  // 乐观态(本地分支靠 update + 快速 refresh 隐藏延迟),必须等被控端经 sessions:patched 回流(网络
  // 往返)才更新 props —— 期间 chip 各字段会先回落默认(`?? defaultModel` / nativeDefaultSourceId)
  // 再跳变。点击即把目标 (model, effort, provider) 乐观显示出来 + 置灰禁用 selector,props(mirror)
  // 追上目标或超时后解除;隧道失败回滚。本地会话恒为 null,行为逐字节不变(保持上方 SSoT-from-props 不变量)。
  const [pendingRemoteSwitch, setPendingRemoteSwitch] = useState<{
    model: string;
    effort: Effort;
    providerId: string | null;
    fastMode: boolean | 'ultrafast';
    directModelPick?: true;
  } | null>(null);
  // device-link 远程切换的「禁用」只绑定隧道 await 进行中(被控端 ack 即解除),**不**等完整 mirror 回流。
  // 原因:providerId 等字段在控制端 mirror 上回流不可靠(远程会话 serverSession 恒空、mirrorSessionFields
  // 只镜像 fastMode),若把禁用绑到 pendingRemoteSwitch 的三元 settle 上,跨来源切换(如 GPT→Opus 必换来源)
  // 会一直 settle 不了、selector 置灰吃满 5s 兜底。乐观显示(chip 不回落默认)仍由 pendingRemoteSwitch 承接。
  const [remoteSwitchInFlight, setRemoteSwitchInFlight] = useState(false);
  // 跨引擎切换的 pending 真源在模块级协调器：切走再切回 / 组件重挂时仍保持发送门禁。
  const agentSwitchInFlight = useSyncExternalStore(
    subscribeAgentSwitchPending,
    () => !!sessionId && hasPendingAgentSwitchOperation(sessionId),
    () => false,
  );
  const agentSendDispatchInFlight = useSyncExternalStore(
    subscribeAgentSwitchPending,
    () => !!sessionId && hasPendingAgentSendDispatch(sessionId),
    () => false,
  );
  useEffect(() => {
    setPendingRemoteSwitch(null);
    setRemoteSwitchInFlight(false);
  }, [sessionId]);

  // Only a new draft inherits application defaults. A missing existing-task
  // snapshot must never become an implicit model switch on the next send.
  const sessionModelLoading = Boolean(sessionId && !initialModel && !runtimeEffective?.model);
  // 新草稿的缺省模型/档位:读本地草稿 lastByVendor
  // (localStorage,按 agent 分槽、sanitize 恒有种子值)。默认模型/档位偏好已全量本地化,
  // 不再依赖服务端 UserPreferences(登录态失效/离线时模型与档位选择必须照常工作)。
  const localVendorDefaults =
    getDraft().lastByVendor[vendorKey === 'pi' ? 'pi' : vendorKey === 'codex' ? 'codex' : 'cc'];
  // session-agent-switch 意图制:意图期内 chip / 选择器显示用户选择的目标
  // (model/effort/provider/fast),props(镜像 DB)仍是旧引擎值——真切换在下一条
  // 消息发送时刻 apply,patched 回流后意图清除、显示交回 props。意图存放在
  // SessionChatState 独立槽位,登记/撤销通过 setState 驱动重渲染,不会改真实
  // agentKind reducer 路由。device-link 远程会话同样适用:意图的权威态在被控端
  // main,控制端 store 里这份是它的镜像(登记时乐观写、重连时读回、push 回流覆盖)。
  const storedIntent = sessionId ? makerChatStore.getAgentSwitchIntent(sessionId) : null;
  const storedAgentSwitchIntent = !remoteHostId ||
    (runtimeAgentKind && isSameEngineNonPiModelIntent(builtinAgentSwitchIntent(storedIntent), runtimeAgentKind))
    ? storedIntent : null;
  // 待切到插件引擎(docs/plans/acp-plugin-bridge.md)的意图由选择器单独呈现；下面内置引擎的展示、
  // 档位与切换链路只看切到内置引擎的意图，行为与没有插件引擎时一致。
  const agentSwitchIntent = builtinAgentSwitchIntent(storedAgentSwitchIntent);
  const pluginEngineSwitchIntent = pluginEngineAgentSwitchIntent(storedAgentSwitchIntent);
  const pluginEngineChoiceLabel = usePluginEngineChoiceLabel();
  // 待切到插件引擎时选择器的 trigger 写「下条：引擎 · 模型」；引擎已不在时用通用名称。
  const pluginEnginePending = useMemo<PluginEnginePendingSelection | undefined>(() => {
    const providerId = pluginEngineSwitchIntent?.providerId;
    if (!pluginEngineSwitchIntent || !providerId) return undefined;
    const targetDeviceId = pluginEngineSwitchIntent.agentDeviceId === undefined
      ? (agentDeviceId ?? null)
      : pluginEngineSwitchIntent.agentDeviceId;
    const engine = findPluginEngineForDisplay(pluginEngines?.engines, { providerId, deviceId: targetDeviceId }) ?? null;
    return {
      providerId,
      engine,
      engineName: engine ? pluginEngineChoiceLabel(engine) : t('newChat.pluginEngines.genericName'),
      modelId: pluginEngineSwitchIntent.model,
      effort: pluginEngineSwitchIntent.effort ?? null,
    };
  }, [pluginEngineSwitchIntent, agentDeviceId, pluginEngines, pluginEngineChoiceLabel, t]);
  const composerSelection = resolveComposerModelSelection({
    current: {
      agentKind: runtimeAgentKind ?? vendorKeyToAgentKind(vendorKey) ?? 'claude-code',
      model: initialModel ?? (sessionId ? '' : localVendorDefaults.model),
      providerId: initialProviderId ?? null,
      effort: initialEffort === null || initialEffort === '' ? null : initialEffort ?? localVendorDefaults.effort,
      fastMode: fastMode ?? false,
    },
    effective: sessionId ? runtimeEffective : undefined,
    pending: sessionId ? runtimePending : undefined,
    intent: agentSwitchIntent,
    optimistic: pendingRemoteSwitch,
  });
  const activeModel = composerSelection.display.model;
  // A missing runtime projection keeps the persisted choice; null/empty session
  // effort remains unspecified instead of sending the display-only fallback.
  const selectedEffort = composerSelection.display.effort ?? initialEffort ?? '';
  // legacy 轴把投影 null 折成 ''（同一份 patched 会同时清掉 initialEffort），'' 不是
  // 用户可见档位：回落持久化基线，避免把「未知」渲染成字面量「低」。
  const activeEffort = selectedEffort || baselineEffort || 'low';
  const activePermissionMode: PermissionMode =
    initialPermissionMode ?? localVendorDefaults.permissionMode;

  // per-session 来源(供应商)选择。session.providerId 尚未在 Session 类型回流前,
  // 这里用本地乐观态承接即时反馈:seed 自 initialProviderId,选择时乐观更新;
  // initialProviderId 变化(将来 session 回流)时跟随。null = 跟随默认路由。
  const currentSessionIdRef = useRef(sessionId);
  const [makePreflight, setMakePreflight] = useState<
    Omit<CindyMakePreflightProps, 'onOpenChange'> | null
  >(null);
  useEffect(() => setMakePreflight(null), [sessionId]);
  currentSessionIdRef.current = sessionId;
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    initialProviderId ?? null,
  );
  // in-flight 远程切换期间不让 mirror 的瞬时回流(可能短暂为空)打断乐观 provider,否则 mark 会闪默认来源。
  useEffect(() => {
    if (pendingRemoteSwitch) return;
    setSelectedProviderId(initialProviderId ?? null);
  }, [initialProviderId, pendingRemoteSwitch]);

  // 意图期的来源与模型/Agent 同属一份乐观展示快照。不能让旧会话的
  // selectedProviderId 继续参与断开态、默认来源与发送来源解析，否则会形成
  // 「目标 Agent + 目标模型 + 旧来源」的混合状态；null 仍表示跟随目标引擎默认路由。
  const activeProviderId = runtimeEffective || composerSelection.pending ? composerSelection.display.providerId : selectedProviderId;

  /**
   * 会话内经统一面板选中的**收藏锚点**(model-selector-unified §1.5,2026-08-17 review 第三轮 G4)。
   *
   * 它曾经刻意只是**渲染进程内存态**(重启 / 刷新 / 换会话即忘),理由是「只是 UI 选中提示,
   * 忘掉等价于从没选过收藏」。Chris 2026-08-19 实测推翻了这条取舍:收藏区置顶、模型行在下面,
   * 锚点一忘,面板就回落到模型行打勾并把列表滚到那一行 —— 用户看到的是「我明明选了收藏第 3
   * 个,打开选单默认焦点永远在下面不在收藏」。所以改成按 sessionId 持久化到
   * `favoriteAnchorMemory`(renderer localStorage,按 owner 分区、LRU 100 条),换会话 / 重启后
   * 仍勾在那一条上。**仍不是用户数据**:不落库、不进 device-link payload,丢了只回落模型行。
   *
   * 读走 `useSessionFavoriteAnchor`(useSyncExternalStore)而不是本地 state:锚点的真相在 store,
   * 再挂一份组件态就要为「换会话 / 跨窗口写入 / 换账号分区」各补一条同步,那正是内存态时代
   * 的三个 effect。写走 `setSessionFavoriteAnchorMemory`,同步落盘。
   *
   * 草稿的同名锚点在 NewMakerDraftRoute(经 `selectedFavoriteUid` prop 传进来),两者不共用:
   * 草稿的锚点按 vendor 分槽、跟着草稿走,会话的锚点按 sessionId 分槽、跟着会话走。
   */
  const sessionFavoriteAnchor = useSessionFavoriteAnchor(sessionId ?? null);
  const setSessionFavoriteAnchor = useCallback(
    (next: SessionFavoriteAnchor | null): void => {
      // ★ 绑**发起这次选择时的** sessionId(闭包捕获的那一份),不是 currentSessionIdRef。
      // 跨引擎选中要等一整条切换事务,收尾时用户可能已经切走会话:读 ref 会把这条锚点记到
      // **新**会话头上(那条会话根本没选过这份收藏,面板会凭空打勾)。锚点描述的是「发起
      // 选择的那条会话选了哪一条收藏」,写回它永远正确;它是否**过期**由显示端的派生校验
      // (effectiveSelectedFavoriteUid 比 wire id / 来源 / 引擎)兜住,不需要靠写入时机去防。
      if (!sessionId) return;
      setSessionFavoriteAnchorMemory(sessionId, next);
    },
    [sessionId],
  );

  // 乐观切换解除:props(被控端 echo 回流的 mirror)追上目标三元组即交回 props;否则 5s 兜底解除
  // (被控端把 effort 降级等导致永不相等时,避免 selector 永久置灰)。
  useEffect(() => {
    if (!pendingRemoteSwitch) return;
    const settled =
      initialModel === pendingRemoteSwitch.model &&
      initialEffort === pendingRemoteSwitch.effort &&
      (initialProviderId ?? null) === pendingRemoteSwitch.providerId &&
      (fastMode ?? false) === pendingRemoteSwitch.fastMode;
    if (settled) {
      setPendingRemoteSwitch(null);
      return;
    }
    const timer = setTimeout(() => setPendingRemoteSwitch(null), 5000);
    return () => clearTimeout(timer);
  }, [initialModel, initialEffort, initialProviderId, fastMode, pendingRemoteSwitch]);

  const agentKind = vendorKeyToAgentKind(vendorKey);
  // device-link 远程会话:能力(模型 / fast / effort)从被控端读;本地会话 deviceLinkDeviceId undefined → 本地。
  const ccCaps = useAgentCapabilities('claude-code', catalogDeviceId);
  const codexCaps = useAgentCapabilities('codex', catalogDeviceId);
  const piCaps = useAgentCapabilities('pi', catalogDeviceId);
  const activeAgentCapabilities =
    agentKind === 'codex'
      ? codexCaps.capabilities
      : agentKind === 'pi'
        ? piCaps.capabilities
        : ccCaps.capabilities;

  // session-agent-switch 入口门控。device-link 远程会话读**被控端**的值；除了基础
  // supportsSessionAgentSwitch，还必须有 v2 CAS 能力。同引擎 no-op 的安全收尾依赖 host
  // 返回修订号，只有基础位的旧 host 无法把自己的 clear push 与外部 ABA 关联，不能开放
  // 一个会随机吞掉模型重选的入口。本机会话恒可用——main 与 renderer 同版本，不能因
  // capabilities 还没加载完而闪掉入口。
  // SSH 远程(remoteHostId)是另一套引擎生命周期,继续不支持,由调用点单独排除。
  // Orca 可原地切换 Agent；角色未加载(undefined)仍 fail-closed，避免冷启动短暂露出入口。
  // 切换事务与 SET_MODEL 都由**任务所在的被控电脑**执行,这两个能力位按它判定,不跟着模型目录
  // 走:Agent 在第三台电脑(目录读那台)且那台离线时,仍要能在这里把 Agent 改回被控电脑。
  // 目录本就在被控电脑时与上面同一份缓存;本机会话不读(下面 !deviceLinkDeviceId 直接放行)。
  const hostCcCaps = useAgentCapabilities(
    deviceLinkDeviceId ? 'claude-code' : null,
    deviceLinkDeviceId ?? undefined,
  );
  const hostCodexCaps = useAgentCapabilities(
    deviceLinkDeviceId ? 'codex' : null,
    deviceLinkDeviceId ?? undefined,
  );
  const hostSupportsRemoteModelWindowRebuild = !!deviceLinkDeviceId && !isScopedPeer(deviceLinkDeviceId) &&
    !remoteHostId && !isProviderShareAgentDeviceId(agentDeviceId) && !(agentDeviceId && runtimeAgentKind === 'pi') &&
    (runtimeAgentKind === 'pi' ? piCaps : hostCcCaps)
      .capabilities?.supportsRemoteModelWindowRebuild === true;
  const ccSupportsSessionAgentSwitch =
    hostCcCaps.capabilities?.supportsSessionAgentSwitch === true &&
    hostCcCaps.capabilities.supportsSessionAgentSwitchCas === true;
  const codexSupportsSessionAgentSwitch =
    hostCodexCaps.capabilities?.supportsSessionAgentSwitch === true &&
    hostCodexCaps.capabilities.supportsSessionAgentSwitchCas === true;
  // 此能力与原子 model-selection payload 同版发布。旧被控端会忽略 SET_MODEL 第 5 参，
  // 因此缺能力位时保留原来的 SET_MODEL → SET_EFFORT → SET_FAST 兼容链；同引擎
  // reselect 入口本就要求 CAS=true，不会退回这条非原子路径。
  const remoteAtomicModelSelectionSupported =
    hostCcCaps.capabilities?.supportsSessionAgentSwitchCas === true ||
    hostCodexCaps.capabilities?.supportsSessionAgentSwitchCas === true;
  // 被控电脑上的协同 Lead / 本机 Worker 能不能换 Agent 所在电脑，由被控端声明(host 级能力，两个
  // 引擎的快照都带)。v0.1.104–v0.1.110 的被控端会拒绝，缺这一位时不列其他电脑与分享。
  const hostSupportsOrcaAgentRelocation =
    hostCcCaps.capabilities?.supportsOrcaAgentRelocation === true ||
    hostCodexCaps.capabilities?.supportsOrcaAgentRelocation === true;
  // 运行设备 Worker(Lead 在另一台电脑)的任务就在它所在的那台：在那台本机打开时由本机这一版处理；
  // 远程查看时要那台声明了此位才开放(更早的版本会拒绝)。
  const hostSupportsOrcaRemoteWorkerAgentRelocation =
    hostCcCaps.capabilities?.supportsOrcaRemoteWorkerAgentRelocation === true ||
    hostCodexCaps.capabilities?.supportsOrcaRemoteWorkerAgentRelocation === true;
  const hostSupportsQueueHeadRetry = !deviceLinkDeviceId
    || hostCcCaps.capabilities?.supportsQueueHeadRetry === true
    || hostCodexCaps.capabilities?.supportsQueueHeadRetry === true;
  // Orca Lead/Worker keeps its workflow identity in the session row and vendor
  // options; it can therefore use the same deferred handoff transaction as a
  // normal session. Remote sessions remain gated by their host capabilities.
  // 任务所属电脑支持切换时，插件引擎任务也能在同一选择器切回内置引擎。
  const pluginEngineTaskSwitchable = !!pluginEngineSession && !!sessionId && !!pluginEngines
    && (!deviceLinkDeviceId || ccSupportsSessionAgentSwitch || codexSupportsSessionAgentSwitch);
  const sessionAgentSwitchSupported =
    (sessionOrcaRole !== undefined && runtimeAgentKind != null &&
      (!deviceLinkDeviceId || ccSupportsSessionAgentSwitch || codexSupportsSessionAgentSwitch)) ||
    pluginEngineTaskSwitchable;

  // 切换写入的串行链与写序号都按 session 存在**模块级**协调层(agentSwitchCoordinator),
  // 不放组件 ref:用户切走再切回时旧组件已卸载但 invoke 仍在飞,新组件若另起空队列 /
  // 归零序号,两个请求会重新并发、旧 ack 会被误判成新鲜。理由与取舍见该模块头注释。
  // 链路重连代际:deviceId 在断链重连期间保持不变,只靠它当依赖的话读回永远不会重试。
  // 断链期间发出的读回会失败(catch 吞掉),断链期间被控端 / 另一控制端改的意图其
  // sessions:patched 推送也收不到 —— 恢复连接后必须重读一次,否则 composer 会一直
  // 停在过期引擎上。非 connected → connected 的每次跃迁 +1,驱动下方 effect 重跑。
  const remoteConnStatus = useRemoteSessionConnection(deviceLinkDeviceId ?? undefined);
  const [remoteReconnectEpoch, setRemoteReconnectEpoch] = useState(0);
  const remoteWasConnectedRef = useRef(false);
  useEffect(() => {
    const connected = remoteConnStatus === 'connected';
    if (connected && !remoteWasConnectedRef.current) setRemoteReconnectEpoch((n) => n + 1);
    remoteWasConnectedRef.current = connected;
  }, [remoteConnStatus]);

  // 会话打开时读回 main 的权威 pending 意图。意图是 main 的内存态、不落库,
  // renderer 换窗口 / 重开视图 / LRU 驱逐后本地镜像为空,不读回就会出现「UI 显示旧引擎、
  // 下一条消息却按意图切换」的错位。device-link 会话直连稳定 deviceId;本地会话走
  // 本机 maker。SSH 是另一套引擎生命周期,继续排除。
  useEffect(() => {
    if (!sessionId || remoteHostId) return;
    let cancelled = false;
    const writeSeq = getAgentSwitchWriteSeq(sessionId);
    const intentRev = makerChatStore.getAgentSwitchIntentRev(sessionId);
    const switchApi = deviceLinkDeviceId
      ? makerApiForDevice(deviceLinkDeviceId)
      : makerApiFor(sessionId);
    void switchApi
      .getSessionAgentSwitchIntent(sessionId)
      .then((authoritativeIntent) => {
        const fresh = isAgentSwitchResponseFresh({
          // 会话在往返期间被切走 → 这次响应不属于当前视图,丢弃。
          cancelled: cancelled || !isSessionScopeCurrent(sessionId, currentSessionIdRef.current),
          writeSeqAtStart: writeSeq,
          writeSeqNow: getAgentSwitchWriteSeq(sessionId),
          intentRevAtStart: intentRev,
          intentRevNow: makerChatStore.getAgentSwitchIntentRev(sessionId),
        });
        if (!fresh) return;
        makerChatStore.mirrorAgentSwitchIntent(sessionId, authoritativeIntent);
      })
      .catch(() => {
        // 老被控端未收录该 channel(CHANNEL_NOT_ALLOWED)、断链或本地读取失败:保留已有镜像,
        // 不擦用户已登记的选择(入口本身已按 capabilities 隐藏)。
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, deviceLinkDeviceId, remoteHostId, remoteReconnectEpoch]);

  // cycle-permission-mode 快捷键 (默认 Shift+Tab) 的轮切候选 —— 与
  // PermissionSelector 用同一份 capabilities.permissionModes 列表, 键盘轮切
  // 与下拉菜单看到的顺序一致。伙伴保留这两个入口；任务设置锁定时一起禁用。
  const permissionCycleOptions = useMemo(
    () =>
      settingsLocked || sharedGuest
        ? []
        : (pluginEnginePermissionModes ?? activeAgentCapabilities?.permissionModes ?? []),
    [activeAgentCapabilities, settingsLocked, sharedGuest, pluginEnginePermissionModes],
  );
  const permissionCycleOptionsRef = useRef(permissionCycleOptions);
  permissionCycleOptionsRef.current = permissionCycleOptions;
  const activePermissionModeRef = useRef(activePermissionMode);
  activePermissionModeRef.current = activePermissionMode;
  // handlePermissionModeChange 定义在 useEditor 之后, ref 桥接 (同 dispatchSendRef)。
  const handlePermissionModeChangeRef = useRef<
    (mode: PermissionMode, options?: { confirmFullAccess?: boolean }) => void | Promise<void>
  >(
    () => {},
  );

  // 计划模式入口门控:agent capability(device-link 老被控端无此字段 → 隐藏)+ 父组件接线。
  // 插件引擎没有计划模式。
  const planModeSupported = !pluginEngineActive && activeAgentCapabilities?.planMode?.supported === true;
  const planModeEntry =
    !sharedGuest && !settingsLocked && planModeSupported && onPlanModeChange
      ? { enabled: planModeEnabled, onToggle: (next: boolean) => void onPlanModeChange(next) }
      : undefined;
  // 当前 activeModel 归属的 agent runtime —— 用于 send 预检里按 (model, agent) 查
  // 「有没有已连接来源」。vendorKey 锁定时直接信任;否则按 capabilities 反推
  // (按 availableModels 归类,不靠 id 前缀猜)。
  const currentModelAgentKind: AgentKind | null = useMemo(() => {
    // 插件引擎的模型不在任何内置目录里：没有内置 Harness，也就不做来源连接 / 断开判定。
    // 插件引擎任务待切到内置引擎时，按目标引擎判定(与内置引擎之间切换一致)。
    if (pluginEngineActive && !agentSwitchIntent) return null;
    if (runtimeEffective || composerSelection.pending) return composerSelection.display.agentKind;
    if (agentKind) return agentKind;
    if ((ccCaps.capabilities?.availableModels ?? []).some((m) => m.id === activeModel)) {
      return 'claude-code';
    }
    if ((codexCaps.capabilities?.availableModels ?? []).some((m) => m.id === activeModel)) {
      return 'codex';
    }
    if ((piCaps.capabilities?.availableModels ?? []).some((m) => m.id === activeModel)) {
      return 'pi';
    }
    return null;
  }, [pluginEngineActive, agentSwitchIntent, activeModel, agentKind, runtimeEffective, composerSelection.pending, composerSelection.display.agentKind, ccCaps.capabilities, codexCaps.capabilities, piCaps.capabilities]);
  // 供应商连接态。effectiveSourceId / sendProviderId / dispatchSend 预检用它。device-link 远程会话 /
  // 草稿用**被控端**供应商目录(隧道),否则用本机(两 hook 都无条件调用,按 deviceLinkDeviceId 取)。
  // SSH 项目:Codex 只走远端主机的原生连接,模型清单读远端;Claude Code / Pi 仍用本机目录。
  // 读远端清单前会确保远端装好 Codex,所以当前不是 Codex 时等用户打开模型选择器再读;
  // 读过一次后保持,换到别的引擎也不丢 Codex 那一组。
  const sshHostId = !deviceLinkDeviceId ? remoteHostId ?? null : null;
  const sshCodexHostId = currentModelAgentKind === 'codex' ? sshHostId : null;
  const [sshCodexRequestedHostId, setSshCodexRequestedHostId] = useState<string | null>(null);
  useEffect(() => {
    if (sshCodexHostId) setSshCodexRequestedHostId(sshCodexHostId);
  }, [sshCodexHostId]);
  const sshCodexCatalogHostId =
    sshHostId && (sshCodexHostId || sshCodexRequestedHostId === sshHostId) ? sshHostId : null;
  const ownSshCodexProviders = useSshCodexProviders(sshCodexCatalogOverride ? null : sshCodexCatalogHostId);
  const sshCodexProviders = sshCodexCatalogOverride ?? ownSshCodexProviders;
  const requestSshCodexCatalog = useCallback(() => {
    if (sshHostId) setSshCodexRequestedHostId(sshHostId);
  }, [sshHostId]);
  const sshCodexCatalog = useMemo<SshCodexCatalog | undefined>(
    () => sshCodexCatalogOverride ?? (sshHostId
      ? sshCodexCatalogHostId
        ? sshCodexProviders
        : { providers: sshCodexProviders.providers, status: 'idle', refresh: requestSshCodexCatalog }
      : undefined),
    [sshCodexCatalogOverride, sshHostId, sshCodexCatalogHostId, sshCodexProviders, requestSshCodexCatalog],
  );
  const localProviders = useProviders();
  const remoteProviders = useDeviceProviders(catalogDeviceId);
  const sshCatalogProviders = useMemo(
    () => sshHostId ? mergeSshCodexCatalog(localProviders.providers, sshCodexProviders.providers) : null,
    [sshHostId, localProviders.providers, sshCodexProviders.providers],
  );
  // 已建立的本机任务跟着账号走：账号被拆出 / 移走后，原来源在这个任务里按账号现在所在的供应商显示和放行
  // (sourceSwitch.ts followedAccountSourceProvider)。草稿、远程、SSH 与其他任务不受影响。
  const taskAccount = useSessionSubscriptionAccount(
    sessionId && !catalogDeviceId && !sshHostId ? activeProviderId : null,
    null,
  );
  const taskSourceProvider = useMemo(
    () => sessionId && !catalogDeviceId && !sshHostId
      && activeProviderId === (runtimeEffective ? runtimeEffective.providerId : initialProviderId)
      ? followedAccountSourceProvider({
          providers: localProviders.providers,
          providerId: activeProviderId,
          account: taskAccount,
          // 只恢复已生效路由；乐观选择的新型号不能借此绕过来源校验。
          agent: runtimeEffective ? runtimeEffective.agentKind : runtimeAgentKind,
          modelId: runtimeEffective ? runtimeEffective.model : initialModel,
        })
      : null,
    [sessionId, catalogDeviceId, sshHostId, localProviders.providers, activeProviderId, taskAccount,
      runtimeEffective, runtimeAgentKind, initialModel, initialProviderId],
  );
  const localTaskProviders = useMemo(
    () => withFollowedAccountSource(localProviders.providers, taskSourceProvider),
    [localProviders.providers, taskSourceProvider],
  );
  const providers = catalogDeviceId ? remoteProviders.providers
    : sshCatalogProviders ?? localTaskProviders;
  const sendProviders = filterChatBridgedCodexProviders(
    providers,
    currentModelAgentKind ?? 'codex',
    !!remoteHostId,
  );

  // 空態(设计 Q7NYAD「ChatInput 空态 · 模型选择器」):当前模型一个已连接来源都没有 →
  // 模型选择器 trigger 化成「连接来源」CTA、Send 禁用。useConnectedSource 仅用于
  // loading 态判定；实际「有没有可发送来源」独立走 sendProviders（已过滤 SSH remote
  // 排除项），两者职责分离以保留 remote guard。
  // 本机沿用 useConnectedSource 的加载态；device-link 必须同时等待被控端 capabilities 与
  // provider 目录，且真实读取失败时 fail closed。只有结构化 unsupported 才允许旧端回退。
  const { loading: localProvidersLoading } = useConnectedSource(currentModelAgentKind, activeModel);
  const remoteModelListStatus = resolveRemoteModelListStatus({
    deviceId: catalogDeviceId,
    agentKind: currentModelAgentKind,
    cc: ccCaps,
    codex: codexCaps,
    pi: piCaps,
    providers: remoteProviders,
  });
  const providersLoading = catalogDeviceId
    ? remoteModelListStatus === 'loading'
    : sshCodexHostId ? sshCodexProviders.status === 'loading' : localProvidersLoading;
  // 统一模型选择器(model-selector-unified M5 / M6)在 composer 上的开关 —— **能力级**那一半
  // 下方还会核对任务引擎是否已确认；不再叠加本地样式偏好。
  //
  // 这一级唯一的降级条件是**没有供应商目录可用**:联合列表(unifiedModelEntries)只认目录里的
  // (provider, agent) 条目,而老被控端不支持 provider:list 时控制端只有一份拍平的
  // capabilities —— 那种情况下开了统一面板就是一张空列表(见 ModelSelector.unifiedPanel
  // 的「已知边界」)。unsupported 是**结构化**判定(isDeviceProvidersUnsupportedError),
  // 不是 providers.length===0:后者在首帧加载中恒成立,拿它当条件会让面板每次打开先闪
  // 一下旧版布局。
  const unifiedModelPanelEnabled = !catalogDeviceId || !remoteProviders.unsupported;
  // 联合列表参与哪些引擎 —— 以**运行时注册结果**为准(device-link 取被控端的)。
  // 撤掉新会话工具条的 AgentSelect 后,它的 hiddenVendors 门禁就落到这里:Pi 二进制缺失
  // 时模型目录照样投影 Pi 模型,只看目录会让用户一路选到 requireAgent 的 not-registered。
  // 未加载完成 → 传 undefined(fail-open,不隐藏任何引擎);当前引擎恒在列。
  const { availableVendors: runtimeAvailableVendors, loaded: runtimeAgentsLoaded } =
    useAvailableAgents(catalogDeviceId);
  const unifiedAgents = useMemo<readonly AgentKind[] | undefined>(() => {
    if (!runtimeAgentsLoaded) return undefined;
    const kinds = UNIFIED_AGENT_KINDS.filter(
      (kind) => (!preserveDraftModel && kind === agentKind) || runtimeAvailableVendors.has(agentKindToVendor(kind)),
    );
    return kinds.length > 0 || preserveDraftModel ? kinds : undefined;
  }, [runtimeAgentsLoaded, runtimeAvailableVendors, agentKind, preserveDraftModel]);
  // 已有 device-link 任务在断链时仍有 pinned deviceId + renderer outbox 可接住发送，
  // 不能因为被控端 provider 目录暂时拉不到就禁用 composer。远程草稿没有既有 session
  // 可以排队，仍与本地任务一样保留来源门禁。
  // model/list only advertises selectable models. An unchanged native SSH route
  // may resume a hidden model; main verifies the persisted host/thread/route.
  const preserveSshCodexRoute = !!sessionId && !!sshCodexHostId &&
    !!activeModel && activeModel === (runtimeEffective?.model ?? initialModel) &&
    (activeProviderId ?? null) === (runtimeEffective ? runtimeEffective.providerId ?? null : initialProviderId ?? null) &&
    (!activeProviderId || activeProviderId === 'openai');
  const enforceConnectedSourceGate = (!sessionId || !catalogDeviceId) && !preserveSshCodexRoute;
  // 新任务选了模型组或「让插件选」：这次用哪个模型、在哪台运行由发送时的选路决定，草稿底层模型的来源
  // 只在选路沿用它时才用得上(由发送回调在选路后检查)。输入框不按底层模型先挡下发送(model-groups.md §5)。
  // 插件引擎同理：它用自己的模型与登录，内置模型的来源检查不适用。
  const sendRoutesOwnModel = (!sessionId && (!!modelGroups?.active || !!pluginModels?.active)) || pluginEngineActive;
  const remoteModelListBlocked = !sendRoutesOwnModel && (
    (!!catalogDeviceId && enforceConnectedSourceGate && remoteModelListStatus !== 'ready') ||
    (!!sshCodexHostId && sshCodexProviders.status !== 'ready'));
  // chatEligibleSourcesForModel(不是裸 sourcesForModel):非聊天模型即便"存在于某个
  // 已连接来源"也不算有可发送来源(issue #882 第 3 点,2026-07 review)——否则 Send
  // 会对着一个 image/embedding 端点放行,而不是显示这里的"去连接"空态。已建会话
  // (sessionId 在)按实际路由口径判(includeDisabled):运行中的会话不因停用打断,
  // 请求仍走原路由,把停用当「无来源」会误禁 Send(PR #744 review 第十轮)。草稿是
  // 新路由选择,保持准入口径(停用拷贝不算可发送来源)。
  // SSH Codex 只接受远端原生连接(main 的 assertSshCodexModel):草稿里残留的本机来源
  // (如网关)即使远端也有同名模型,发出去也会被拒(LAZY_CREATE_FAILED),这里先拦下。
  const sshCodexSourceUnsupported =
    !!sshCodexHostId && !!activeProviderId && activeProviderId !== 'openai';
  const hasConnectedSendSource = currentModelAgentKind
    ? chatEligibleSourcesForModel(sendProviders, activeModel, currentModelAgentKind, {
        onlyConnected: true,
        includeDisabled: !!sessionId,
      }).length > 0 && !sshCodexSourceUnsupported
    : false;
  const noConnectedSource =
    enforceConnectedSourceGate &&
    !!currentModelAgentKind &&
    !sendRoutesOwnModel &&
    !providersLoading &&
    !remoteModelListBlocked &&
    // 老被控端明确不支持 provider:list 时只能依据 capabilities 放行；不能把缺少
    // provider 镜像误判成权威的「没有已连接来源」。
    (!catalogDeviceId || !remoteProviders.unsupported) &&
    !hasConnectedSendSource;

  // 会话显式选中的来源已断开(如外部删除订阅 OAuth 凭证):trigger 显示「已断开」错误态 +
  // Send 禁用,不再静默回退默认来源图标(否则界面显示 XD、main 懒创建却按 DB 里的来源报
  // no_oauth,用户无法自查)。仅本地已建会话适用 ——
  //   · 草稿(无 sessionId):sendProviderId 会 null 化 → 建会话回落默认路由,回落图标即真实,不判断开;
  //   · device-link 远程会话:连接态在被控端,控制端不判。
  // providersLoading 期间不判(规则同 noConnectedSource,避免首帧闪断开态)。
  const selectedSourceDisconnected =
    !!sessionId &&
    !catalogDeviceId &&
    !preserveSshCodexRoute &&
    isSelectedSourceDisconnected({
      providers,
      agent: currentModelAgentKind,
      modelId: activeModel,
      selectedProviderId: activeProviderId,
      providersLoading,
    });

  // Only the unchanged session selection may delegate source readiness to the host. A new user
  // selection must pass the normal source checks, including optimistic switches.
  const unchangedHostSelection = !!sessionId &&
    !composerSelection.pending && !agentSwitchIntent && !pendingRemoteSwitch &&
    activeModel === composerSelection.current.model && currentModelAgentKind === composerSelection.current.agentKind &&
    (activeProviderId ?? null) === (composerSelection.current.providerId ?? null);

  const pendingManagedRouteSwitch = !!sessionId &&
    modelGroups?.managedMeta?.pendingSwitch === true &&
    !agentSwitchIntent && !pendingRemoteSwitch &&
    activeModel === composerSelection.display.model && currentModelAgentKind === composerSelection.display.agentKind &&
    (activeProviderId ?? null) === (composerSelection.display.providerId ?? null);

  const canAttemptBaselineRecovery = unchangedHostSelection && !!runtimeEffective && allowBaselineRecovery;
  // Local source-disconnected flags are intentionally skipped when `catalogDeviceId` is set
  // (readiness lives on the remote peer). Keep managed recovery active for smart-routed tasks
  // sitting on another computer so send bypasses the stale remote vendor auth probe and reaches
  // the host's pre-send model-group failover when that computer is offline or lost its source.
  const canRecoverManagedSource = ((unchangedHostSelection && allowManagedSourceSwitch) || pendingManagedRouteSwitch) &&
    !sshCodexSourceUnsupported && (selectedSourceDisconnected || noConnectedSource || !!catalogDeviceId);

  // 当前**生效来源 id**(= ModelSelector 高亮的 activeSourceId 同口径):显式选中且仍可连、
  // 且提供当前模型 → 用它;否则只在“提供当前模型”的来源里取原生默认。providerModelMemory
  // 按 (agent, 来源) 分槽记 (model, effort),写入 / 恢复都以这个 id 为 key,保证对称。
  const effectiveSourceId = useMemo<string | null>(() => {
    const kind = currentModelAgentKind;
    if (!kind) return null;
    return effectiveSourceIdForModel(providers, activeProviderId, activeModel, kind);
  }, [providers, currentModelAgentKind, activeProviderId, activeModel]);

  // 发送保留显式连接，由 main 验证；目录不可用不能将账号身份变为默认账号。
  // 关键:这里**绝不**把"跟随默认"具体化成原生默认 id(如 'xd')——默认 cohort 必须保持
  //   providerId=null,路由才回落 spawn-aware 默认(字节级不变,no-break);写成显式 'xd'
  //   会改走 catalog gateway-key 路由(见 provider-route.ts),破坏默认 cohort 的路由/缓存基线。
  // The same-engine picker is a preview; the host admits the actual switch.
  const sendCurrentSelection = isSameEngineNonPiModelIntent(agentSwitchIntent, composerSelection.current.agentKind);
  const sendModel = sendCurrentSelection ? composerSelection.current.model : activeModel;
  const sendEffort = sendCurrentSelection ? composerSelection.current.effort ?? '' : selectedEffort;
  const sendProviderId = (sendCurrentSelection ? composerSelection.current.providerId : activeProviderId) || null;

  // 模型预设采用「全局默认 + 已创建会话保护」:
  //   - 本地草稿 / 已创建会话的**非选中行**都读写 providerModelMemory,所以同一
  //     (agent, model) 的 effort/fast 会跨对话、跨来源即时同步。
  //   - 已创建会话的当前选中行由 ModelSelector 读取 live props(DB / runtime),不会被其它对话改写;
  //     该会话切走后再切回此模型,才会采用最新全局预设。
  //   - 首页草稿无 live 会话,NewMakerDraftRoute 会把当前显示模型的 props 也从全局预设派生。
  //   - device-link 必须使用被控端镜像 override;旧被控端拿不到镜像时宁可无记忆,也不掺控制端本机。
  //   - 远程 Agent(Agent 在另一台电脑;任务在本机,或在远程控制的被控电脑上)用本机为那台电脑
  //     单独记的一份(按电脑分开,跨重启保留),不掺本机目录与被控电脑镜像的记忆。
  useProviderModelMemoryVersion();
  useAgentDeviceModelMemoryVersion();
  const modelMemory = useMemo<ModelMemoryAccessors | undefined>(() => {
    if (sshHostId) return SSH_PROJECT_MODEL_MEMORY;
    // 模型目录在运行 Agent 的另一台电脑(那台的来源 id 与本机、被控电脑的都不是一回事)。
    if (effectiveAgentDeviceId) return agentDeviceModelMemoryAccessors(effectiveAgentDeviceId);
    // device-link 远程草稿 / 会话:用纯显示镜像 override(读被控端全局预设、写穿被控端)。
    if (modelMemoryOverride) return modelMemoryOverride;
    // 旧被控端拿不到镜像:宁可无记忆,也不掺控制端本机。
    if (deviceLinkDeviceId) return undefined;
    return LOCAL_MODEL_MEMORY;
  }, [effectiveAgentDeviceId, deviceLinkDeviceId, modelMemoryOverride, sshHostId]);
  /**
   * 任务所在电脑那份目录的档位记忆:本机任务 = 本机预设;被控电脑上的任务 = 被控电脑的镜像
   * (写穿过去,旧被控端没有镜像时不记)。Agent 在别的电脑时浏览 / 换回任务所在电脑都用它。
   */
  const taskComputerModelMemory = deviceLinkDeviceId ? modelMemoryOverride : LOCAL_MODEL_MEMORY;

  // 远程 Agent · 新任务草稿:模型面板左侧栏同时列出其他电脑上的供应商。本机草稿先列本机目录;
  // 建到被控电脑的草稿(被控电脑支持时调用方才传候选电脑)先列被控电脑的目录与它的镜像记忆。
  const remoteAgentOptions = useMemo<RemoteAgentSelectorOptions | undefined>(
    () =>
      !sessionId &&
      agentLocationAware &&
      !remoteHostId &&
      remoteAgentDevices &&
      remoteAgentDevices.length > 0
        ? {
            devices: remoteAgentDevices,
            catalogHostDeviceId,
            selectedDeviceId: agentDeviceId,
            ...(deviceLinkDeviceId ? { homeDeviceId: deviceLinkDeviceId } : {}),
            ...(taskComputerModelMemory ? { localModelMemory: taskComputerModelMemory } : {}),
            deviceModelMemory: agentDeviceModelMemoryAccessors,
          }
        : undefined,
    [
      sessionId,
      agentLocationAware,
      deviceLinkDeviceId,
      taskComputerModelMemory,
      remoteHostId,
      remoteAgentDevices,
      catalogHostDeviceId,
      agentDeviceId,
    ],
  );

  // 把「用户在当前来源下选定的 (model, effort)」记进模型全局预设,供其它非活跃行和之后的
  // 模型切换恢复。agent / 来源缺失(未知模型 / 0 已连接来源)/ device-link 无镜像时静默跳过。
  const rememberProviderChoice = useCallback(
    (modelId: string, eff: Effort) => {
      if (sshCodexHostId) return;
      const kind = currentModelAgentKind;
      if (kind && effectiveSourceId && modelId) {
        if (modelMemory?.setChoice) {
          modelMemory.setChoice(kind, effectiveSourceId, modelId, eff);
        } else if (!catalogDeviceId) {
          setProviderModelChoice(kind, effectiveSourceId, modelId, eff);
        }
      }
    },
    [currentModelAgentKind, effectiveSourceId, modelMemory, catalogDeviceId, sshCodexHostId],
  );

  const folderOpen = folderPickerOpen ?? internalFolderOpen;
  const setFolderOpen = onFolderPickerOpenChange ?? setInternalFolderOpen;
  // `dispatchSend` 在取发送快照后可能等待 effort / enqueue。清空前 composer 必须只读，
  // 避免快照后的编辑被成功清理误删。乐观清空后只放开打字；发送按钮和设置控件仍由
  // sendDispatchInFlight 锁到 onSend 结算，避免按钮亮着点了却被 in-flight guard 静默丢掉。
  const [sendDispatchInFlight, setSendDispatchInFlight] = useState(false);
  const [waitingForFolders, setWaitingForFolders] = useState(false);
  const waitingForFoldersRef = useRef(false);
  const [allowTypeDuringSend, setAllowTypeDuringSend] = useState(false);
  queueEditCancelAllowedRef.current = !sendDispatchInFlight && !waitingForFolders;
  const composerEditorLocked = disabled || sendDispatchInFlight || waitingForFolders;
  const composerMutationLockedRef = useRef(composerEditorLocked);
  composerMutationLockedRef.current = composerEditorLocked;
  // 快捷键截图「添加到输入框」按可见输入框的实际草稿键投递; 与「+ → 截图…」同样只收本机附件。
  // 发送 / 交接中 (编辑器锁定) 时截图延后投递, 不写进即将被发送流程清空的草稿。
  useEffect(() => storageKey && localAttachmentPickerEnabled
    ? registerComposerTarget(storageKey, () => mergedCardRef.current, () => composerMutationLockedRef.current)
    : undefined, [storageKey, localAttachmentPickerEnabled]);

  useEffect(() => {
    setWorkingDir(initialWorkingDir ?? null);
  }, [initialWorkingDir]);

  // ── Tiptap editor ──────────────────────────────────────────────────
  // The composer remains intentionally small: it has paragraphs, hard breaks,
  // atomic chips, and only the list nodes needed to preserve Markdown list
  // structure while editing. It does not use StarterKit, whose headings and
  // marks are not part of the chat input contract.
  const [, setTick] = useState(0);
  const refreshComposerRef = useRef<(() => void) | null>(null);
  refreshComposerRef.current = () => setTick((t) => t + 1);
  const renderSnapshotRef = useRef<ComposerRenderSnapshot | null>(null);
  const draftSaveSchedulerRef = useRef<ReturnType<typeof createComposerDraftSaveScheduler> | null>(
    null,
  );
  draftSaveSchedulerRef.current ??= createComposerDraftSaveScheduler();
  useEffect(() => storageKey ? registerDraftFlush(storageKey, () => {
    if (storageKeyForDraftRef.current === storageKey) draftSaveSchedulerRef.current?.flush();
  }) : undefined, [storageKey]);
  const caretScrollEditorRef = useRef<Editor | null>(null);
  const caretScrollSchedulerRef = useRef<ReturnType<typeof createComposerFrameScheduler> | null>(
    null,
  );
  caretScrollSchedulerRef.current ??= createComposerFrameScheduler(() => {
    const current = caretScrollEditorRef.current;
    if (current) scrollCaretIntoView(current);
  });
  const scheduleCaretScroll = (ed: Editor): void => {
    caretScrollEditorRef.current = ed;
    caretScrollSchedulerRef.current?.schedule();
  };
  useEffect(
    () => () => {
      caretScrollSchedulerRef.current?.cancel();
    },
    [],
  );
  const insertPastedTextChip = (view: EditorView, text: string) => {
    const display = tRef.current('newChat.pastedText.chipLabel', {
      lines: countPasteLines(text),
    });
    const node = view.state.schema.nodes.pastedTextChip.create({ text, display });
    view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
  };

  const editor = useEditor({
    // React receives only the narrow snapshots above; Tiptap keeps ordinary
    // transactions inside its editor view instead of rerendering ChatInput.
    shouldRerenderOnTransaction: false,
    // Match the legacy textarea's `autoFocus` prop — on mount, focus the
    // editor at the end so the user can continue typing after restored text.
    // Tiptap treats boolean `true` as `focus('start')`; its deferred mount
    // autofocus would otherwise overwrite routed Plugin/Create end-focus.
    // doc 模式下必须关掉,理由见上方 disableAutofocus prop 注释。
    autofocus: !disableAutofocus && !disabled ? 'end' : false,
    editable: !composerEditorLocked,
    extensions: [
      Document,
      Paragraph.configure({ HTMLAttributes: { dir: 'auto' } }),
      Text,
      ComposerListItem,
      ComposerBulletList,
      ComposerOrderedList,
      ComposerHardBreak,
      History,
      Placeholder.configure({
        placeholder: resolvedPlaceholder,
        // Only show placeholder when the editor is truly empty — Tiptap's
        // default is to show it on every empty paragraph, which feels wrong
        // when the user adds newlines.
        showOnlyWhenEditable: true,
        showOnlyCurrent: false,
      }),
      MentionChipNode,
      ComposerQuoteNode,
      PastedTextChipNode,
      WindowsSelectionReplacement.configure({
        enabled: window.electronAPI.platform === 'win32',
      }),
      // macOS Ctrl+A / Ctrl+E 按"当前行"(hardBreak 分行)移到行首 / 行尾,
      // 而不是 Tiptap 默认的整段开头 / 结尾。
      ComposerLineEdgeKeymap.configure({
        enabled: window.electronAPI.platform === 'darwin',
      }),
      // 可选 Vim 模式（默认关闭）：支持 Esc 进入 Normal 模式及 w/b/e/$/^/d/y/c 等经典操作。
      ComposerVimExtension.configure({
        enabled: vimModeEnabled,
        onStateChange: (snapshot) => onComposerVimStateChangeRef.current(snapshot),
      }),
      // 空输入框全选 / 全选后删空都会在行首留一块幽灵高亮(空 paragraph 被整体框进
      // AllSelection,删空后 Chromium 的 DOM selection 也不跟着折叠)。见模块头注释。
      EmptyDocSelectionGuard,
      CjkPunctDecoration,
      ComposerListIndentDecoration,
      VoiceInputDraftDecoration,
      MentionDragCaretDecoration,
      GhostCommandDecoration,
      SlashCommandDecoration,
      QuickStartPillMark,
    ],
    editorProps: {
      clipboardTextSerializer: (slice) => serializeEditorSlice(editorRef.current, slice),
      // typing-first：键盘字符输入是唯一开窗入口（handleTextInput 不会在程序性
      // dispatch / 语音回填时触发）；IME 组合输入在 onUpdate 里补（见该处注释）。
      handleTextInput: (view, from, _to, text) => {
        markComposerTypingActivity();
        const leadingSlash = (from === 1 ? text : view.state.doc.textContent).startsWith('/');
        onComposerTypingRef.current?.(leadingSlash);
        return false; // 不拦截默认插入
      },
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': resolvedPlaceholder,
        class: cn(
          // py + 负 my:.ProseMirror 自身是 overflow 裁剪容器,inline 装饰
          // (ghost-cmd-pill 的 padding/border)会超出 22px 行盒 1~3px,padding
          // 把裁剪边界外扩 3px 兜住绘制,负 margin 抵消占位——文字位置与输入框
          // 高度零变化(同右侧 -mr/pr 破出惯例)。max-h 同步 +6 保持可视行数不变。
          'w-full min-h-[22px] max-h-[186px] overflow-y-auto py-[3px] -my-[3px] pr-[11px]',
          // tabular-nums:等宽数字。系统字体默认数字是比例宽度("1" 比 "2" 窄),
          // 多行列表 "1. / 2. / 3." 的点和正文会逐行漂移;等宽数字让前缀宽度
          // 一致、列表自然对齐。ComposerListIndentDecoration 会额外为整条列表
          // 行保留换行后的视觉缩进。
          'text-15 leading-[1.467] font-normal tabular-nums',
          'text-[var(--chat-input-text)]',
          'focus:outline-none',
          // Tailwind can't target ProseMirror placeholder pseudo — handled
          // below in globals.css via `.ProseMirror p.is-editor-empty:first-child::before`
          // (placeholder extension relies on that CSS hook).
        ),
      },
      handleDOMEvents: {
        copy: (view, event) => handleOversizedPastedTextChipClipboard(view, event, false),
        cut: (view, event) => handleOversizedPastedTextChipClipboard(
          view,
          event,
          true,
          view.editable && !composerMutationLockedRef.current,
        ),
        paste: (view, event) => {
          const clipboard = event.clipboardData;
          if (!clipboard || view.composing || !view.editable) return false;
          const text = clipboard.getData('text/plain');
          if (
            text.length <= LONG_PASTE_MAX_CHARS ||
            Array.from(clipboard.items).some((item) => item.kind === 'file')
          ) return false;

          // Never hand multi-megabyte clipboard HTML to ProseMirror. A bounded
          // extractor can preserve Cindy reference atoms while ordinary text
          // stays folded in the existing paste-card node.
          event.preventDefault();
          if (composerMutationLockedRef.current) return true;
          onComposerTypingRef.current?.();
          const structuredSlice = parseOversizedStructuredClipboard(
            clipboard.getData(CINDY_COMPOSER_CLIPBOARD_MIME) || clipboard.getData('text/html'),
            text,
            view.state.schema,
            editorRef.current,
            (value) => tRef.current('newChat.pastedText.chipLabel', { lines: countPasteLines(value) }),
          );
          if (structuredSlice) {
            view.dispatch(view.state.tr.replaceSelection(structuredSlice).scrollIntoView());
          } else {
            insertPastedTextChip(view, text);
          }
          return true;
        },
        dragstart: (view, event) => {
          if (handleOversizedPastedTextChipDrag(view, event as DragEvent)) return true;
          const target = event.target;
          if (!(target instanceof HTMLElement)) return false;
          if (
            !target.closest('[data-mention-chip], [data-pasted-text-chip], [data-composer-quote]')
          ) {
            return false;
          }
          internalMentionDragActiveRef.current = true;
          return false;
        },
        dragend: () => {
          internalMentionDragActiveRef.current = false;
          setMentionDragCaret(editorRef.current, null);
          return false;
        },
        compositionend: (view) => {
          // The final IME commit can bypass input rules. Wait until
          // ProseMirror releases its native composition DOM, then promote a
          // trailing Markdown list row if one was committed as plain text.
          setTimeout(() => {
            if (view.isDestroyed || view.composing) return;
            promoteTrailingPlainListParagraph(view);
          }, 0);
          return false;
        },
      },
      handleClickOn(_view, _pos, node, nodePos, _event, direct) {
        // 长文本粘贴 chip:点击打开 ToolPayloadLightbox 的可编辑 text 模式。
        // 仅 direct 命中(点在节点本体上)才消费,避免吞掉普通文本点击。
        if (direct && node.type.name === 'pastedTextChip') {
          setPastedTextEditTarget({
            nodePos,
            originalText: (node.attrs as PastedTextChipAttrs).text,
          });
          return true;
        }
        return false;
      },
      handlePaste(view, event, slice) {
        if (composerMutationLockedRef.current) return true;
        const pastedStart = slice.content.firstChild?.textContent;
        const leadingSlash = (view.state.selection.from <= 1 && pastedStart
          ? pastedStart : view.state.doc.textContent).startsWith('/');
        onComposerTypingRef.current?.(leadingSlash);
        // Intercept clipboard file/folder/image. Three sources to handle,
        // matching the onDrop logic below:
        //   1. Folder copied from OS file manager  → addFolderPath (@dir chip)
        //   2. File(s) copied from OS file manager → addFiles (real path via
        //      getPathForFile; no base64 read in renderer)
        //   3. Bitmap on clipboard with no backing file (screenshot, web
        //      "Copy image") → addClipboardImage
        const items = event.clipboardData?.items;
        if (items && items.length > 0) {
          const filesWithPath: File[] = [];
          let handledAny = false;
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind !== 'file') continue;
            const file = item.getAsFile();
            if (!file) continue;
            const entry = item.webkitGetAsEntry?.();
            if (entry?.isDirectory) {
              let folderPath = '';
              try {
                folderPath = window.electronAPI.getFilePath(file);
              } catch {
                /* ignore */
              }
              if (folderPath) {
                addFolderPathRef.current(folderPath, file);
                handledAny = true;
              }
              continue;
            }
            // Try to resolve a real OS path. Files copied from Explorer/Finder
            // expose one; in-memory bitmaps (screenshots) do not.
            let realPath = '';
            try {
              realPath = window.electronAPI.getFilePath(file);
            } catch {
              /* ignore */
            }
            if (realPath) {
              filesWithPath.push(file);
              handledAny = true;
            } else if (item.type.startsWith('image/')) {
              addClipboardImageRef.current(file);
              handledAny = true;
            }
          }
          if (filesWithPath.length > 0) addFilesRef.current(filesWithPath);
          if (handledAny) {
            // Prevent default so the file/image doesn't insert as inline
            // content — we handle it as an attachment instead. Text content
            // in the same paste event is intentionally discarded; mixed
            // clipboard (file + text) is rare.
            return true;
          }
        }
        // ── 文本粘贴变换管线(pastePipeline.ts,命中即停)──
        // 放在 html 分支之前:从消息 / 飞书等复制的内容常同时带 text/html
        // payload,同样要走管线。
        const text = event.clipboardData?.getData('text/plain');
        const html = event.clipboardData?.getData('text/html');

        // 0. 自家 chip 的剪贴板回环:HTML 带本编辑器的 chip 标记(复制 / 剪切
        //    含 @chip / 粘贴文本 chip 的选区)时,整个粘贴交回 ProseMirror 默认
        //    HTML 解析原样还原——atom chip 在 text/plain 里没有文本投影,下面
        //    任何基于 text/plain 的分支都会把 chip payload 丢掉(review P2)。
        if (html && htmlCarriesOwnChipMarkup(html)) return false;

        // 1. 长文本 → 折叠为 PastedTextChip(点击预览,发送时原文内联)。
        if (text && isLongPasteText(text)) {
          event.preventDefault();
          insertPastedTextChip(view, text);
          return true;
        }

        // 2. 深链 / 独立路径 → text / session / project / path 分段:
        //    session、project 即时成 chip(session 裸链接先短 ID 占位,标题
        //    异步原地补齐——sessionLinkPaste.ts);整段粘贴仅为一个工作区
        //    绝对路径时,path 段先落纯文本,stat 确认存在后原地升级
        //    为 @chip(pathPaste.ts);日志或叙述中的路径保持字面原文。
        const segments = text
          ? segmentPastedContent(text, { workingDir: workingDirRef.current })
          : null;
        // Plain Markdown pasted into the final empty row should enter the same
        // structured document model as a typed list marker. Paste does not run
        // Tiptap input rules, so normalize it explicitly at this boundary.
        if (text && !segments) {
          const normalizedPaste = plainTextToComposerDocument(text);
          const { state } = view;
          const { $from } = state.selection;
          const pasteIntoTrailingEmptyLine = isTrailingEmptyTopLevelParagraph(view);
          const pasteIntoBlockSelection = isTopLevelBlockSelection(view);

          if (
            composerDocumentContainsList(normalizedPaste) &&
            (pasteIntoTrailingEmptyLine || pasteIntoBlockSelection)
          ) {
            event.preventDefault();
            const paragraphPosition = $from.before(1);
            const replacement = (normalizedPaste.content ?? []).map((node) =>
              state.schema.nodeFromJSON(node),
            );
            if (pasteIntoTrailingEmptyLine && $from.parent.content.size > 0) {
              replacement.unshift(state.schema.nodes.paragraph.create());
            }
            const fragment = Fragment.from(replacement);
            const tr = pasteIntoTrailingEmptyLine
              ? state.tr.replaceWith(
                  paragraphPosition,
                  paragraphPosition + $from.parent.nodeSize,
                  fragment,
                )
              : state.tr.replaceSelection(new Slice(fragment, 0, 0));
            if (pasteIntoTrailingEmptyLine) tr.setSelection(TextSelection.atEnd(tr.doc));
            view.dispatch(tr.scrollIntoView());
            return true;
          }
        }
        if (segments) {
          event.preventDefault();
          const { state } = view;
          // 相邻 text/path 段先合并进 buf(path 以原文落地),flush 时按 `\n`
          // 拆成 text + hardBreak 节点:编辑器用 hardBreak 表达可见换行,裸
          // `\n` 塞进 text 节点会在输入框里塌缩成空白(PR #970 review P2);
          // serializeEditorContent 已把 hardBreak 还原为 `\n`,发送内容不变。
          const nodes: Array<ReturnType<typeof state.schema.text>> = [];
          let textBuf = '';
          const flushText = () => {
            if (!textBuf) return;
            textBuf.split('\n').forEach((part, i) => {
              if (i > 0) nodes.push(state.schema.nodes.hardBreak.create());
              if (part) nodes.push(state.schema.text(part));
            });
            textBuf = '';
          };
          // path 段记录「插入后文档中的区间」交给 pathPaste 做 stat 后升级——
          // 只动本次粘贴落地的那一段,不做全文档扫描(review P1)。偏移即
          // 字符偏移:text 按长度累计,`\n` 会变 hardBreak 但 nodeSize 同为 1,
          // mentionChip 原子节点 nodeSize 为 1;replaceSelection 把内容落在
          // selection.from 起。
          const insertFrom = state.selection.from;
          let offset = 0;
          const pathRanges: PendingPathRange[] = [];
          for (const seg of segments) {
            if (seg.kind === 'text') {
              textBuf += seg.text;
              offset += seg.text.length;
            } else if (seg.kind === 'path') {
              pathRanges.push({
                absPath: seg.path,
                from: insertFrom + offset,
                to: insertFrom + offset + seg.path.length,
              });
              textBuf += seg.path;
              offset += seg.path.length;
            } else {
              flushText();
              nodes.push(
                state.schema.nodes.mentionChip.create(
                  seg.kind === 'session'
                    ? pastedSessionChipAttrs(seg)
                    : pastedProjectChipAttrs(seg),
                ),
              );
              offset += 1;
            }
          }
          flushText();
          suppressListNormalizationRef.current = true;
          try {
            view.dispatch(
              state.tr.replaceSelection(new Slice(Fragment.from(nodes), 0, 0)).scrollIntoView(),
            );
          } finally {
            suppressListNormalizationRef.current = false;
          }
          const ed = editorRef.current;
          if (ed) {
            resolveSessionChipTitles(ed);
            const wd = workingDirRef.current;
            if (pathRanges.length > 0 && wd) {
              upgradePastedPathsToChips(ed, pathRanges, wd, {
                remoteHostId: remoteHostIdRef.current,
                deviceLinkDeviceId: deviceLinkDeviceIdRef.current,
              });
            }
          }
          return true;
        }
        // When clipboard carries both HTML and plain text (common when
        // copying links from Feishu / Slack / Notion / Claude Code), the
        // HTML payload looks like <a href="...">Page Title</a>. Default
        // ProseMirror parsing strips the <a> tag (no Link mark installed)
        // and keeps only the visible text — turning the URL into a title.
        // Force plain text in this case so the raw URL is preserved.
        // (自家 chip 标记的 HTML 已在管线第 0 步交回 ProseMirror,不会走到这。)
        if (html && text) {
          event.preventDefault();
          view.dispatch(view.state.tr.insertText(text));
          return true;
        }
        return false;
      },
      handleDrop(_view, event) {
        // Session-link drops are inserted by the outer composer drop handler.
        // Consume the event here first so ProseMirror does not also insert the
        // drag source's `text/plain` fallback (the raw session id).
        if (event.dataTransfer?.getData(SESSION_LINK_DROP_MIME).trim()) {
          event.preventDefault();
          return true;
        }
        const payload = decodeComposerMentionPayload(
          event.dataTransfer?.getData(COMPOSER_MENTION_MIME) ?? '',
        );
        internalMentionDragActiveRef.current = false;
        setMentionDragCaret(editorRef.current, null);
        if (!payload) return false;
        event.preventDefault();
        return true;
      },
      handleKeyDown(view, event) {
        // typing-first：真实键盘的删除键与字符输入同属活跃编辑，纳入开窗；
        // 程序性删除（commands.deleteSelection 等）不走 keydown，不受影响。
        if (event.key === 'Backspace' || event.key === 'Delete') {
          markComposerTypingActivity();
        }
        // 首页建议预览正遮住正文时,编辑器可能仍持有焦点:先撤掉预览并吞掉这一键,
        // 保证编辑与发送永远作用在用户看得见的正文上。纯修饰键不算。
        if (
          !['Shift', 'Meta', 'Control', 'Alt', 'CapsLock'].includes(event.key) &&
          promptPreviewInputGuardRef.current()
        ) {
          event.preventDefault();
          return true;
        }

        // 语音听写润色后按 Cmd/Ctrl+Z 独立撤销回原始 ASR 文本（预润色上屏路径）。
        if (voiceInputHandleUndoKeyDownRef.current?.(event)) {
          event.preventDefault();
          return true;
        }

        // Delegate panel navigation keys (↑ ↓ Enter Esc Tab) when a
        // palette is open. We can't read React state from here directly,
        // but we expose a ref-based escape hatch via `panelBridgeRef`.
        const bridge = panelBridgeRef.current;
        if (bridge?.captureKey(event)) {
          event.preventDefault();
          return true;
        }

        // Tab / Shift+Tab — 光标在结构化列表里时调整列表层级(大纲式编辑)。
        // 放在 captureKey 之后(palette 打开时 Tab 归 palette),推荐提示词与
        // cycle-permission-mode 之前:在列表里 Shift+Tab 不会误切权限模式。
        if (handleComposerListTab(view, event)) {
          event.preventDefault();
          return true;
        }

        // Tab — 填入推荐提示词(编辑器为空 + 推荐激活 + 无修饰键)。
        // 放在 captureKey 之后:palette 打开时 Tab 归 palette。
        // 放在 cycle-permission-mode 之前:裸 Tab 不会误触 Shift+Tab 权限轮切。
        if (
          event.key === 'Tab' &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.repeat &&
          !event.isComposing &&
          acceptPromptRecommendationRef.current()
        ) {
          event.preventDefault();
          return true;
        }

        // cycle-permission-mode (registry 默认 Shift+Tab, 用户可改绑) —— 输入框
        // 聚焦时轮切会话权限模式。放在 captureKey 之后: palette 打开时 Tab 归
        // palette。IME composition / repeat 跳过; 可用模式不足 2 个时不消费,
        // Shift+Tab 保持原生反向焦点导航。
        if (
          !event.repeat &&
          !event.isComposing &&
          getAppShortcutCombos('cycle-permission-mode').some((c) => matchesKeyboardEvent(event, c))
        ) {
          if (disabledRef.current) return false;
          const next = getNextPermissionMode(
            activePermissionModeRef.current,
            permissionCycleOptionsRef.current,
          );
          if (!next) return false;
          event.preventDefault();
          // 快捷键轮切没有列表说明可看: 升级到完全访问时仍先确认。
          void handlePermissionModeChangeRef.current(next, { confirmFullAccess: true });
          return true;
        }

        // Vim 模式（默认关闭）：位于 palette / Tab / 权限轮切之后、原有 Esc 停止任务之前。
        // - Insert 模式下第 1 次 Esc 切回 Normal 模式，不停止运行中的任务；
        // - Normal 模式下再按 Esc（无挂起操作符时）交回下方原有逻辑（取消排队编辑 / 停止任务）；
        // - Vimium 快速导航提示层或预览浮层打开时让位给顶层浮层。
        if (!isVimHintsActive() && !(event.key === 'Escape' && hasOpenLightboxLayer())) {
          if (
            handleComposerVimKeyDown(view, event, {
              editor: editorRef.current,
              onBoundaryVerticalScroll: (direction) => {
                scrollMainPane(direction, 'step');
              },
            })
          ) {
            return true;
          }
        }

        // ESC — back out of the topmost thing the user is interacting with.
        if (event.key === 'Escape') {
          if (isVimHintsActive() || hasOpenLightboxLayer()) return false;
          if (
            queueEditingClientIdRef.current &&
            queueEditCancelAllowedRef.current &&
            onQueueEditCancelRef.current
          ) {
            event.preventDefault();
            onQueueEditCancelRef.current();
            return true;
          }
          // Existing behaviour: abort running task (same as clicking Stop).
          // If queued messages exist, useCCAgentChat.stopSession pauses them
          // instead of sending the next one immediately.
          if (showStopButtonRef.current && onStopRef.current) {
            event.preventDefault();
            onStopRef.current();
            return true;
          }
          return false;
        }

        // A history undo intentionally restores the marker as plain text. Keep
        // the queued live promotion from immediately converting it again.
        if (
          event.key.toLowerCase() === 'z' &&
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey
        ) {
          suppressListNormalizationRef.current = true;
          queueMicrotask(() => {
            suppressListNormalizationRef.current = false;
          });
        }

        // ↑ / ↓ — browse user message history when editor is empty
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const history = userHistoryRef.current;
          if (history.length === 0) return false;

          const editorInstance = view.state.doc;
          const idx = historyIndexRef.current;
          // atom chip 无文本投影,textContent 判空会把只含 chip 的草稿误当
          // 空:进入历史浏览的 replaceWith 会整段覆盖、粘贴 payload 静默
          // 丢失(review P2)。唯一例外是我们刚从 history 恢复且仍逐节点相等
          // 的文档——quoted history 本来就含 quote atom,必须允许继续 ↑/↓;
          // 浏览中途新增/修改任意 chip 后 eq 失配,仍不介入。
          const isUnmodifiedHydratedHistory =
            idx >= 0 && hydratedHistoryDocumentRef.current?.eq(editorInstance) === true;
          if (!isUnmodifiedHydratedHistory && !composerDocIsEmpty(editorInstance)) return false;
          const isEmpty = composerDocIsEmpty(editorInstance);
          const replaceWithHistoryEntry = (entry: ComposerHistoryEntry) => {
            const historyDocument = view.state.schema.nodeFromJSON(
              composerHistoryEntryToDocument(entry),
            );
            const tr = view.state.tr.replaceWith(
              0,
              view.state.doc.content.size,
              historyDocument.content,
            );
            view.dispatch(tr);
            hydratedHistoryDocumentRef.current = tr.doc;
          };

          if (event.key === 'ArrowUp') {
            // Only enter history browsing when the editor is empty or already browsing
            if (idx === -1 && !isEmpty) return false;
            if (idx === -1) {
              // Save current draft before browsing (full doc JSON preserves marks)
              draftRef.current = view.state.doc.toJSON();
            }
            const next = Math.min(idx + 1, history.length - 1);
            if (next === idx) return false; // already at oldest
            historyIndexRef.current = next;
            replaceWithHistoryEntry(history[next]);
            event.preventDefault();
            return true;
          }

          if (event.key === 'ArrowDown' && idx >= 0) {
            const next = idx - 1;
            historyIndexRef.current = next;
            const tr = view.state.tr;
            if (next === -1) {
              // Restore draft from saved doc JSON (preserves marks like quickStartPill)
              const draft = draftRef.current;
              if (draft) {
                const draftDocument = view.state.schema.nodeFromJSON(draft);
                tr.replaceWith(0, view.state.doc.content.size, draftDocument.content);
              } else {
                tr.delete(0, view.state.doc.content.size);
              }
              view.dispatch(tr);
              hydratedHistoryDocumentRef.current = null;
              draftRef.current = null;
            } else {
              replaceWithHistoryEntry(history[next]);
            }
            event.preventDefault();
            return true;
          }
        }

        // Backspace — structured list items exit through the schema command;
        // legacy plain Markdown rows keep the prefix-deletion fallback so
        // pasted and restored text remains editable without a migration pass.
        // 意识指令胶囊排最后:只在胶囊亮起且光标停在胶囊外(尾随空格之后)才
        // 接管,胶囊内一律原样落回原生逐字删。
        if (
          event.key === 'Backspace' &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          !event.isComposing &&
          (handleStructuredListBackspace(view) ||
            applyListBackspace(view) ||
            applyGhostCommandBackspace(view))
        ) {
          event.preventDefault();
          return true;
        }

        const isMultiline =
          event.key === 'Enter' &&
          getComposerSendShortcutPreference() === 'smart' &&
          isSmartComposerDraftMultiline({
            doc: view.state.doc,
            voiceBusyOnCurrentComposer: voiceBusyOnCurrentComposerRef.current,
            voiceDraftText: voiceDraftTextRef.current,
          });

        // Newline keys follow the send preference for both structured lists
        // and plain Markdown restored from old drafts or pasted text.
        if (handleComposerListEnter(view, event, getComposerSendShortcutPreference(), isMultiline)) {
          event.preventDefault();
          return true;
        }

        // Resolve the configurable send shortcut after structured list handling.
        // Native mode keeps Enter available to Tiptap for paragraph breaks and
        // IME composition; queue/steer modes continue through the existing
        // send and voice state machines.
        const enterIntent = resolveComposerEnterIntent(event, getComposerSendShortcutPreference(), {
          turnRunning: showStopButtonRef.current,
          queuePaused: hasPausedQueueRef.current,
          platform: window.electronAPI?.platform,
          followUpBehavior: getComposerFollowUpBehavior(),
          alternateOnModifier: canSteerRunningTurnRef.current,
          multiline: isMultiline,
        });
        if (enterIntent === 'native') return false;
        if (enterIntent === 'ignore') {
          event.preventDefault();
          return true;
        }
        if (enterIntent === null) return false;

        event.preventDefault();
        if (enterIntent === 'queue' || enterIntent === 'steer') {
          const isEditorEnterTarget =
            event.target instanceof Node && view.dom.contains(event.target);
          if (
            voiceInputStateRef.current === 'listening' &&
            voiceInputCanStopAndSendRef.current &&
            isEditorEnterTarget &&
            !isVoiceInputShortcutMatch(event, voiceShortcutRef.current)
          ) {
            event.stopPropagation();
            void voiceInputStopAndSendRef.current(enterIntent);
            return true;
          }
          void voiceInputStopAndSendRef.current(enterIntent);
          return true;
        }
        return false;
      },
    },
    // Tick state on every update so triggerState below recomputes.
    onUpdate: ({ editor: ed, transaction }) => {
      const syntheticRangeEnd = syntheticAtRangeEndRef.current;
      if (syntheticRangeEnd !== null && transaction.docChanged) {
        syntheticAtRangeEndRef.current = transaction.mapping.map(syntheticRangeEnd, 1);
      }
      // 普通输入只通过 showRecommendationOverlay 隐藏 session 级推荐，不销毁它；
      // 用户把正文重新清空时即可恢复。发送路径会在 clearContent 前同步消费 Store 条目，
      // 因而不会复活上一轮推荐。
      if (
        !suppressListNormalizationRef.current &&
        !ed.view.composing &&
        !listPromotionQueuedRef.current &&
        hasTrailingPlainListParagraph(ed.view)
      ) {
        listPromotionQueuedRef.current = true;
        queueMicrotask(() => {
          listPromotionQueuedRef.current = false;
          if (!ed.isDestroyed && !suppressListNormalizationRef.current && !ed.view.composing) {
            promoteTrailingPlainListParagraph(ed.view);
          }
        });
      }
      const nextRenderSnapshot = composerRenderSnapshot(
        composerTriggerSnapshotOf(ed),
        !composerDocIsEmpty(ed.state.doc),
        getComposerSendShortcutPreference() === 'smart' &&
          isSmartComposerDraftMultiline({
            doc: ed.state.doc,
            voiceBusyOnCurrentComposer: voiceBusyOnCurrentComposerRef.current,
            voiceDraftText: voiceDraftTextRef.current,
          }),
      );
      if (shouldRefreshComposerRender(renderSnapshotRef.current, nextRenderSnapshot)) {
        renderSnapshotRef.current = nextRenderSnapshot;
        refreshComposerRef.current?.();
      }
      if (!composerMentionDragActiveRef.current) {
        lastComposerSelectionFromRef.current = ed.state.selection.from;
      }
      // composer-draft-per-session: persist the current Tiptap JSON for
      // this session so switching away/back restores it. Skip while we're
      // restoring (setContent fires onUpdate too — would otherwise race /
      // recurse on rapid switches).
      if (isRestoringRef.current) {
        // 即便是 restore，也要补一次滚动——切换 session 后光标常落在末尾
        scheduleCaretScroll(ed);
        return;
      }
      // typing-first 调度：键盘输入已在 handleTextInput 开窗；这里只补 IME 组合
      // 输入（composition 期间不触发 handleTextInput，ProseMirror 给组合事务自动
      // 带 'composition' meta）。语音回填、草稿恢复、发送后清空等程序性写入两者
      // 皆不命中，不会误开窗口。
      if (
        transaction.docChanged &&
        (ed.view.composing || transaction.getMeta('composition') === true)
      ) {
        markComposerTypingActivity();
        onComposerTypingRef.current?.(ed.getText().startsWith('/'));
      }
      // composer-draft-mount-race 修复 (issue #40):hydration 还没跑过 → 这次
      // onUpdate 是 Tiptap mount 期间的初始触发(空 editor),不能写 store。
      if (!hasHydratedRef.current) {
        scheduleCaretScroll(ed);
        return;
      }
      const sk = storageKeyForDraftRef.current;
      if (!sk) {
        scheduleCaretScroll(ed);
        return;
      }
      const dataOwnerAtSchedule = editorDataOwnerRef.current;
      // silent: 自己写自己——不通知 subscribeComposerDraft 监听器，避免回灌
      // setContent 把光标位置/IME 组合状态打乱。把 JSON 序列化和写入都放进短
      // debounce,生命周期边界由 flush 强制落最后一版。
      //
      // voice-input session-switch 草稿串味修复:`ed.getJSON()` 故意延后到
      // debounce 触发那一刻才读(保住上面这条 perf 优化——不在每次按键都同步
      // 序列化整份文档)。但 storageKeyForDraftRef 在语音输入 stop/refine/send
      // 的 async 等待期间会「故意滞后」于 storageKey prop(见该 ref 声明处注释),
      // 期间若这条 debounce 定时器还没触发,restoreNextDraft 就可能先跑完
      // setContent 把编辑器换成下一个 session 的文档、再把 ref 切到新 key —
      // 定时器这时才触发的话,`ed.getJSON()` 读到的已经是下一个 session 的内容,
      // 却仍会存进这里捕获的旧 `sk` 下,串味覆盖旧会话草稿。任务真正执行时重新核对
      // ref 是否还等于调度时捕获的 `sk`,不等就说明编辑器内容已经不再属于它,直接
      // 跳过这次写入(旧会话的最终内容已由 saveCurrentEditorDraft 在切换前存妥)。
      draftSaveSchedulerRef.current?.schedule(() => {
        if (storageKeyForDraftRef.current !== sk) return;
        // Owner id only: a same-owner generation bump (Ghost projection repair
        // every access-token refresh) keeps this editor and its draft namespace
        // valid, and nothing remounts to re-capture the generation. Gating on
        // the exact generation silently dropped every keystroke save afterwards.
        if (!isDataOwnerIdCurrent(dataOwnerAtSchedule)) return;
        const existing = getComposerDraft(sk);
        saveComposerDraft(
          sk,
          {
            text: ed.getJSON(),
            attachments: existing?.attachments ?? [],
            quotes: existing?.quotes ?? [],
            browserComments: existing?.browserComments ?? [],
            ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
            ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
          },
          { silent: true },
        );
      });
      // chat-input-autoscroll fix: 输入超过 max-h 后，让光标随内容追底
      scheduleCaretScroll(ed);
    },
    onSelectionUpdate: ({ editor: ed }) => {
      const nextRenderSnapshot = composerRenderSnapshot(
        composerTriggerSnapshotOf(ed),
        !composerDocIsEmpty(ed.state.doc),
        renderSnapshotRef.current?.multiline ?? false,
      );
      if (shouldRefreshComposerRender(renderSnapshotRef.current, nextRenderSnapshot)) {
        renderSnapshotRef.current = nextRenderSnapshot;
        refreshComposerRef.current?.();
      }
      if (!composerMentionDragActiveRef.current) {
        lastComposerSelectionFromRef.current = ed.state.selection.from;
      }
      // 方向键移动光标也要跟随（例如 ↓ 把光标从可见区移到 doc 末尾）
      scheduleCaretScroll(ed);
    },
    onBlur: () => {
      draftSaveSchedulerRef.current?.flush();
      // Focus left the editor. Spec F1/F2 require the palette to close on
      // blur. We defer by a microtask so mouse-click selections on the
      // palette (which also blur the editor momentarily) still register.
      setTimeout(() => {
        // 焦点落进面板自己的搜索框时不算离开:「+」面板盖住输入框,点搜索框必然
        // 先让编辑器失焦,按旧口径会把刚打开的面板立刻关掉。
        const active = document.activeElement;
        if (active instanceof Element && active.closest('[data-composer-suggestion-search]')) return;
        if (!panelHoverRef.current) {
          // Close both palettes by suppressing the current trigger position.
          // The triggerState recomputes on next tick — if it is still
          // active, the suppressed-at check keeps it closed.
          const ed = editorRef.current;
          if (!ed) return;
          const t = detectTrigger(ed.state, slashBuddyNameRef.current);
          if (t.kind === 'slash') setSuppressedSlashAt(t.from);
          else if (t.kind === 'at') setSuppressedAtAt(t.from);
          // 合成打开的统一面板同样随失焦关闭(「+」按钮本身 mousedown
          // preventDefault 不夺焦,不会触发这里)。
          setSyntheticAtAnchor(null);
        }
      }, 0);
    },
  });

  const insertComposerMentionDrop = useCallback(
    (e: ReactDragEvent<HTMLElement>): boolean => {
      if (!editor || editor.isDestroyed) return false;
      const payload = decodeComposerMentionPayload(e.dataTransfer.getData(COMPOSER_MENTION_MIME));
      if (!payload) return false;

      const at = lastComposerSelectionFromRef.current ?? editor.state.selection.from;
      if (payload.type === 'directory') {
        appendMentionChip(
          editor,
          {
            kind: 'dir',
            label: payload.name,
            path: payload.relPath,
          },
          { at },
        );
        return true;
      }

      appendMentionChip(
        editor,
        {
          kind: 'file',
          label: payload.name,
          path: payload.relPath,
        },
        { at },
      );
      return true;
    },
    [editor],
  );

  const insertSessionLinkDrop = useCallback(
    (e: ReactDragEvent<HTMLElement>): boolean => {
      if (!editor || editor.isDestroyed) return false;
      const href = e.dataTransfer.getData(SESSION_LINK_DROP_MIME).trim();
      if (!href) return false;
      const at = lastComposerSelectionFromRef.current ?? editor.state.selection.from;
      appendMentionChip(editor, pastedSessionChipAttrs({ href, label: null }), { at });
      lastComposerSelectionFromRef.current = editor.state.selection.from;
      resolveSessionChipTitles(editor);
      return true;
    },
    [editor],
  );

  // Hold a live ref to the editor for handlers that mount before Tiptap
  // exposes it through React (e.g. the blur handler above).
  const editorRef = useRef<Editor | null>(null);
  useEffect(() => storageKey && editor
    ? registerPluginUiDraftEditor(storageKey, editor, () => composerMutationLockedRef.current)
    : undefined, [storageKey, editor]);
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    setComposerVimEnabled(editor.view, vimModeEnabled);
  }, [editor, vimModeEnabled]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    resetComposerVimToInsert(editor.view);
  }, [editor, sessionId]);

  useEffect(() => {
    if (!editor) return;

    const probe = createComposerInputLatencyProbe({ log: composerPerfLog });
    const markDocumentUpdate = ({ editor: activeEditor }: { editor: Editor }): void => {
      probe.markUpdate({
        kind: 'document',
        composing: activeEditor.view.composing,
        docSize: activeEditor.state.doc.content.size,
      });
    };
    const markSelectionUpdate = ({ editor: activeEditor }: { editor: Editor }): void => {
      probe.markUpdate({
        kind: 'selection',
        composing: activeEditor.view.composing,
        docSize: activeEditor.state.doc.content.size,
      });
    };

    editor.on('update', markDocumentUpdate);
    editor.on('selectionUpdate', markSelectionUpdate);
    return () => {
      editor.off('update', markDocumentUpdate);
      editor.off('selectionUpdate', markSelectionUpdate);
      probe.dispose();
    };
  }, [editor]);

  // Message action menu “Add to chat”: reuse the exact session-chip insertion
  // path used by clipboard paste, at the last composer caret position.
  useEffect(() => {
    if (!editor || !sessionId) return;
    return subscribeSessionLinkInsert(({ targetSessionId, href }) => {
      if (targetSessionId !== sessionId || editor.isDestroyed) return;
      const at = lastComposerSelectionFromRef.current ?? editor.state.selection.from;
      appendMentionChip(editor, pastedSessionChipAttrs({ href, label: null }), { at });
      lastComposerSelectionFromRef.current = editor.state.selection.from;
      resolveSessionChipTitles(editor);
    });
  }, [editor, sessionId]);

  // 徽标类引导动作(如 PR 徽标在 gh 未登录时点击):把一句现成提示词填进
  // 输入框并聚焦,只填不发。发送中 / 语音占用时与键盘输入同锁,静默忽略。
  useEffect(() => {
    if (!editor || !sessionId) return;
    return subscribePromptInsert(sessionId, (request) => {
      if (request.targetSessionId !== sessionId || editor.isDestroyed) return false;
      if (composerMutationLockedRef.current || !editor.isEditable) return false;
      if ('pluginInstanceId' in request) {
        const roster = composerGhostsRef.current;
        const ghost = findInstalledGhostByInstanceId(roster, request.pluginInstanceId);
        if (!ghost?.enabled) return false;
        if (ghost.manifest.command) return placeGhostAtComposerStart(editor, ghost, roster);
        const prompt = pluginSuggestionComposerText('', ghost, t, roster).trim();
        const chain = editor.chain().focus('end');
        if (!editor.isEmpty) chain.splitBlock();
        chain.insertContent({ type: 'text', text: prompt }).run();
      } else {
        insertPromptIntoEditor(editor.chain(), { isEmpty: editor.isEmpty, text: request.text });
      }
      lastComposerSelectionFromRef.current = editor.state.selection.from;
      return true;
    });
  }, [editor, sessionId, t]);

  const handleSavePastedText = useCallback(
    (text: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || !pastedTextEditTarget) return;

      const nextAttrs =
        text.length === 0
          ? null
          : {
              text,
              display: t('newChat.pastedText.chipLabel', {
                lines: countPasteLines(text),
              }),
            };
      applyPastedTextChipEdit(
        currentEditor,
        pastedTextEditTarget.nodePos,
        pastedTextEditTarget.originalText,
        nextAttrs,
      );
    },
    [pastedTextEditTarget, t],
  );

  const handleClosePastedTextEdit = useCallback(() => {
    setPastedTextEditTarget(null);
    // ToolPayloadLightbox calls onClose after its fade-out; restore composer focus
    // only after the overlay has relinquished its primary textarea.
    requestAnimationFrame(() => editorRef.current?.commands.focus());
  }, []);

  // 意识指令确认胶囊:清单推给 GhostCommandDecoration(装/卸/唤醒/沉睡即时
  // 反映;plugin 不自己查 listSync,同步 IPC 不进 keystroke 热路径)。
  // 目录级禁用同判(ghostWorkdirFilter):被禁用的意识胶囊不亮——渲染层
  // 绝不比发送层乐观;禁用变更会广播 ghosts:changed,清单引用变化时重滤。
  const installedGhosts = useInstalledGhosts(deviceLinkDeviceId === null);
  const installedGhostsRef = useRef(installedGhosts);
  installedGhostsRef.current = installedGhosts;
  const trigger: TriggerState = editor ? detectTrigger(editor.state, buddy?.name) : NONE_TRIGGER;
  const pluginCompletionKey = pluginUiCandidates.completion.length && trigger.kind !== 'none' &&
    (trigger.kind === 'at' || trigger.sigil === '/') && !remoteHostId && !deviceLinkDeviceId
    ? JSON.stringify([storageKey, pluginCompletionAuthority, trigger.kind, trigger.from, trigger.query]) : '';
  pluginCompletionKeyRef.current = pluginCompletionKey;
  const pluginCompletionItems = pluginCompletionKey && pluginCompletionResult?.key === pluginCompletionKey
    ? pluginCompletionResult.items : undefined;
  const canInsertPluginCompletion = (from: number, query: string, key: string) => {
    if (!editor || editor.isDestroyed || editor.view.composing || composerMutationLockedRef.current) return false;
    if (pluginCompletionKeyRef.current !== key || !editor.state.selection.empty) return false;
    // 触发符可能是 ASCII `/`,也可能是它的输入法别名(`、`,见 composerTrigger)。
    // 比对文档里实际写入的那个字符与它的选区区间,而不是把 `/` 写死在这里。
    const typedSigil = editor.state.doc.textBetween(from, from + 1);
    const run = editor.state.doc.textBetween(from, editor.state.selection.from, '\n', '\uFFFC');
    return run === `${typedSigil}${query}`;
  };
  const remoteComposerGhosts = useRemoteComposerGhosts(
    deviceLinkDeviceId,
    workingDir,
    syntheticAtAnchor !== null ||
      trigger.kind === 'at' ||
      (trigger.kind === 'slash' && trigger.sigil === '$'),
    remoteReconnectEpoch,
  );
  const localDisabledGhostIds = useWorkdirDisabledGhostIds(workingDir, installedGhosts, deviceLinkDeviceId === null);
  const pluginsForMenu = useMemo(
    () => deviceLinkDeviceId
      ? remoteComposerGhosts.ghosts
      : deviceLinkDeviceId === null && localDisabledGhostIds
        ? projectGhostComposerEntries(installedGhosts, [...localDisabledGhostIds])
        : [],
    [deviceLinkDeviceId, remoteComposerGhosts.ghosts, installedGhosts, localDisabledGhostIds],
  );
  const composerGhostsRef = useRef(pluginsForMenu);
  composerGhostsRef.current = pluginsForMenu;
  const ghostsForCommand = pluginsForMenu;
  const pluginAvailableIds = useMemo(
    () =>
      new Set(
        ghostsForCommand
          .filter((ghost) => ghost.enabled)
          .map((ghost) => installedGhostStoragePart(ghost)),
      ),
    [ghostsForCommand],
  );
  // 统一建议面板的插件条目(旧 `+` 菜单口径的并集):可用项可选,无指令或
  // Host 入口或未生效项保留展示但置灰(entry 级 disabled + 原因)。
  const pluginSuggestions = useMemo<ComposerPluginSuggestion[]>(() => {
    return pluginsForMenu.map((ghost) => {
      const hasCommand = !!ghost.manifest.command;
      const hasComposerEntry = hasCommand;
      const instanceId = installedGhostStoragePart(ghost);
      const selectable = pluginAvailableIds.has(instanceId) && hasComposerEntry;
      const entryKey = ghost.manifest.command ?? '';
      return {
        item: {
          type: 'plugin-command' as const,
          name: ghost.manifest.name,
          relPath:
            ghost.manifest.command ??
            `cindy://plugin/${instanceId}`,
          pluginId: instanceId,
          ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
          sourceLabel: entryKey,
          _nameLower: `${ghost.manifest.name} ${entryKey}`.toLowerCase(),
          _relPathLower: `${entryKey} ${instanceId}`.toLowerCase(),
        },
        ...(selectable
          ? {}
          : {
              disabled: true,
              disabledReason: t(
                !pluginAvailableIds.has(instanceId)
                  ? 'extraDirs.pluginDisabled'
                  : ghost.hasSkill
                    ? 'extraDirs.pluginAgentInvoked'
                    : 'extraDirs.pluginNoCommand',
              ),
            }),
      };
    });
  }, [deviceLinkDeviceId, pluginsForMenu, pluginAvailableIds, remoteHostId, t]);
  const ghostSourceLabels = useMemo<GhostSourceLabels>(
    () => ({ team: t('settings.ghosts.commandPaletteSource.team') }),
    [t],
  );
  useEffect(() => {
    setGhostCommandRoster(editor, ghostsForCommand, ghostSourceLabels);
  }, [editor, ghostsForCommand, ghostSourceLabels]);

  const handleVoiceInputPermissionRequired = useVoiceMicrophonePermissionPrompt();

  const voiceOwnerStorageKeyRef = useRef<string | undefined>(undefined);
  const frozenVoiceSendRef = useRef<{
    kind: 'send' | 'persist';
    sourceStorageKey: string;
    serialized: SerializedComposerContent;
    attachments: AttachedFile[];
    comments: BrowserCommentDraftItem[];
  } | null>(null);
  const recordingSamplesRef = useRef<RecordingSamplesRef['current']>(null);
  const voiceInputOptions = useMemo(
    () => ({
      onSamples: (pcm: ArrayBuffer) => recordingSamplesRef.current?.(pcm),
      onMicrophonePermissionRequired: handleVoiceInputPermissionRequired,
      shouldApplyToEditor: () =>
        voiceOwnerStorageKeyRef.current === undefined ||
        voiceOwnerStorageKeyRef.current === storageKeyForDraftRef.current,
      getDraftStorageKey: () => storageKeyForDraftRef.current,
    }),
    [handleVoiceInputPermissionRequired],
  );

  const voiceInputBusyRef = useRef(false);
  const voiceInputStopAndSendPromiseRef = useRef<Promise<void> | null>(null);
  const onComposerVoiceDetachedRef = useRef(onComposerVoiceDetached);
  onComposerVoiceDetachedRef.current = onComposerVoiceDetached;

  // Declared before useVoiceInput so React 19 runs this cleanup first
  // (declaration order). Arm must be visible before the voice hook decides
  // whether to cancel or settle; otherwise the run is cancelled and a later
  // unmount can skip microphone teardown.
  useEffect(() => {
    if (!editor) return;
    const dataOwnerAtEffect = editorDataOwnerRef.current;
    return () => {
      // Owner id only (see the keystroke save above): only a real owner change
      // must discard the editor's snapshot instead of persisting it.
      if (!isDataOwnerIdCurrent(dataOwnerAtEffect)) {
        draftSaveSchedulerRef.current?.cancel();
        return;
      }
      draftSaveSchedulerRef.current?.flush();
      const editorStorageKey = storageKeyForDraftRef.current;
      if (!editorStorageKey) return;
      const existing = getComposerDraft(editorStorageKey);
      const hasText = !isEditorEmpty(editor);
      if (hasText || existing) {
        saveComposerDraft(
          editorStorageKey,
          {
            text: editor.getJSON(),
            attachments: existing?.attachments ?? [],
            quotes: existing?.quotes ?? [],
            browserComments: existing?.browserComments ?? [],
            ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
            ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
          },
          { silent: true },
        );
      }
      const persistKey = voiceOwnerStorageKeyRef.current ?? editorStorageKey;
      // Only arm the composer that still owns this voice run. After a session
      // switch the switch effect already persists to the source; do not write
      // the source preview into the destination draft.
      if (
        voiceInputBusyRef.current &&
        !voiceInputStopAndSendPromiseRef.current &&
        persistKey &&
        persistKey === editorStorageKey
      ) {
        armDetachedVoiceDraftPersist(
          persistKey,
          voiceDraftTextRef.current.trim(),
          onComposerVoiceDetachedRef.current?.(),
        );
      }
    };
  }, [editor]);

  const voiceInput = useVoiceInput(editor, disabled, messages, voiceInputOptions);
  if (voiceInput.isBusy) {
    if (voiceOwnerStorageKeyRef.current === undefined) {
      voiceOwnerStorageKeyRef.current = storageKeyForDraftRef.current ?? storageKey;
    }
  } else {
    voiceOwnerStorageKeyRef.current = undefined;
    if (frozenVoiceSendRef.current?.kind === 'persist') {
      frozenVoiceSendRef.current = null;
    }
  }
  voiceDraftTextRef.current = voiceInput.draftText;
  const voiceBusyOnCurrentComposer = voiceLocksCurrentComposer({
    isBusy: voiceInput.isBusy,
    ownerStorageKey: voiceOwnerStorageKeyRef.current,
    currentStorageKey: storageKeyForDraftRef.current,
  });
  voiceBusyOnCurrentComposerRef.current = voiceBusyOnCurrentComposer;
  const composerMutationLocked = composerEditorLocked || voiceBusyOnCurrentComposer;
  const canReceiveComposerDrag = () => !!sessionId && storageKey === sessionId && !sharedGuest &&
    !composerMutationLocked && !remoteHostId && !deviceLinkDeviceId && !getSessionDeviceId(sessionId) &&
    typeof window.electronAPI?.maker?.redeemComposerAttachmentDrag === 'function';
  // Only the composer that owns the run explains why someone else's words are missing.
  const showSpeakerFilteredNotice = voiceInput.speakerFiltered && voiceBusyOnCurrentComposer;
  useEffect(() => {
    onComposerVoiceBusyChange?.(voiceBusyOnCurrentComposer);
  }, [onComposerVoiceBusyChange, voiceBusyOnCurrentComposer]);
  const typingLockedOutsideDictation =
    disabled || waitingForFolders || (sendDispatchInFlight && !allowTypeDuringSend);
  const composerTypingLocked = typingLockedOutsideDictation || voiceBusyOnCurrentComposer;
  const retainVoiceInputContext =
    voiceBusyOnCurrentComposer && !typingLockedOutsideDictation && window.electronAPI?.platform === 'darwin';
  composerMutationLockedRef.current = composerTypingLocked;
  // Attach before the effect that makes the focused editor read-only. A change
  // in lock ownership alone must not emit another Tiptap document update.
  useEffect(() => {
    if (retainVoiceInputContext && editor && !editor.isDestroyed) {
      return retainDictationInputContext(editor);
    }
  }, [editor, retainVoiceInputContext]);
  useEffect(() => {
    editor?.setEditable(!composerTypingLocked);
  }, [composerTypingLocked, editor]);

  const captureSendFocusForRestore = useComposerSendFocusRestore(editor, composerTypingLocked);
  const { settings: voiceInputSettings } = useVoiceInputSettings();
  const voiceInputShortcutLabel = useMemo(
    () => formatVoiceInputShortcut(voiceInputSettings.shortcut),
    [voiceInputSettings.shortcut],
  );
  const voiceConversationButtonRef = useRef<HTMLButtonElement>(null);
  const wasVoiceConversationActive = useRef(voiceConversationActive);
  useEffect(() => {
    if (
      wasVoiceConversationActive.current &&
      !voiceConversationActive &&
      onStartVoiceConversation &&
      !editor?.isFocused
    )
      voiceConversationButtonRef.current?.focus();
    wasVoiceConversationActive.current = voiceConversationActive;
  }, [voiceConversationActive, onStartVoiceConversation, editor]);
  const handleVoiceInputStart = useCallback((): boolean => {
    // 同步 claim 录音后立刻返回是否占用；授权确认（beforeStart）与启动提示音
    // 由 useVoiceInput 的后台启动流程继续处理。
    onComposerTypingRef.current?.();
    return voiceInput.start({
      startedAt: performance.now(),
      beforeStart: onBeforeVoiceInputStart,
      onStartFeedback: voiceInputSettings.playInteractionSound ? playVoiceInputStartCue : undefined,
    });
  }, [onBeforeVoiceInputStart, voiceInput.start, voiceInputSettings.playInteractionSound]);

  const playVoiceInputEndCueNow = useCallback(() => {
    if (!voiceInputSettings.playInteractionSound) return;
    playVoiceInputEndCue();
  }, [voiceInputSettings.playInteractionSound]);

  const handleVoiceInputStop = useCallback(
    async (options?: { waitForRefinement?: boolean }) => {
      await voiceInput.stop({
        onReadyForEndCue: playVoiceInputEndCueNow,
        waitForRefinement: options?.waitForRefinement,
      });
    },
    [voiceInput.stop, playVoiceInputEndCueNow],
  );
  const handleVoiceInputPlainStop = useCallback(
    () => handleVoiceInputStop({ waitForRefinement: true }).catch(() => undefined),
    [handleVoiceInputStop],
  );
  const handleVoiceInputStopWithRefinement = useCallback(
    (options?: { waitForRefinement?: boolean }) =>
      handleVoiceInputStop({ waitForRefinement: options?.waitForRefinement ?? true }).catch(
        () => undefined,
      ),
    [handleVoiceInputStop],
  );

  const voiceShortcutRef = useRef(voiceInputSettings.shortcut);
  const voiceInputSettingsRef = useRef(voiceInputSettings);
  voiceInputSettingsRef.current = voiceInputSettings;
  const voiceInputStateRef = useRef(voiceInput.state);
  const voiceInputGetStateRef = useRef(voiceInput.getState);
  const voiceInputPrepareRef = useRef(voiceInput.prepare);
  voiceInputHandleUndoKeyDownRef.current = voiceInput.handleUndoKeyDown;
  const voiceInputStopRef = useRef(handleVoiceInputStopWithRefinement);
  voiceInputBusyRef.current = voiceInput.isBusy;
  voiceDraftTextRef.current = voiceInput.draftText;
  const voiceInputCancelRef = useRef(voiceInput.cancel);
  const voiceInputStopAndSendRef = useRef<
    (deliveryMode?: MessageDeliveryMode) => void | Promise<void>
  >(() => {});
  const composerSubmitRequestSendRef = useRef<(() => void | Promise<void>) | null>(null);
  const voiceInputCanStopAndSendRef = useRef(false);
  const composerCanSubmitRef = useRef(false);
  const handleVoiceInputStartRef = useRef(handleVoiceInputStart);
  // The voice lifecycle locks surrounding composer mutations while listening,
  // but that must not disable the shortcut that stops the active recording.
  // Keep this ref on the external composer lock only (disabled / send preflight).
  const disabledRef = useRef(composerEditorLocked);
  const disableAutofocusRef = useRef(disableAutofocus);
  const focusOnStorageKeyChangeRef = useRef(focusOnStorageKeyChange);
  const latestStorageKeyRef = useRef<string | undefined>(storageKey);
  const currentStorageKeyRef = useRef<string | undefined>(storageKey);
  currentStorageKeyRef.current = storageKey;
  latestStorageKeyRef.current = storageKey;
  const storageKeyTransitionSeqRef = useRef(0);
  const storageKeyTransitionRecoveryRef = useRef<RemoteOptimisticTransitionCheckpoint | null>(null);
  const sendButtonRef = useRef<HTMLElement | null>(null);
  const voiceShortcutPressRef = useRef<{
    shortcut: VoiceInputShortcut;
    longPress: boolean;
    timer: number | null;
  } | null>(null);
  const voiceShortcutActionInFlightRef = useRef(false);
  const voiceShortcutStopAfterStartRef = useRef(false);
  const voiceShortcutStartedFromPressRef = useRef(false);
  const voiceShortcutSuppressNextReleaseRef = useRef(false);
  const localVoiceShortcutHandledAtRef = useRef(0);
  const globalVoiceShortcutStartHandledAtRef = useRef(0);
  const globalVoiceShortcutSuppressReleaseFromLocalRef = useRef(false);
  const workLouderVoiceGestureRef = useRef<ReturnType<
    typeof createWorkLouderCodexVoiceGesture
  > | null>(null);

  useEffect(() => {
    voiceShortcutRef.current = voiceInputSettings.shortcut;
  }, [voiceInputSettings.shortcut]);

  useEffect(() => {
    voiceInputStateRef.current = voiceInput.state;
    voiceInputGetStateRef.current = voiceInput.getState;
    voiceInputPrepareRef.current = voiceInput.prepare;
    voiceInputHandleUndoKeyDownRef.current = voiceInput.handleUndoKeyDown;
    voiceInputStopRef.current = handleVoiceInputStopWithRefinement;
    voiceInputCancelRef.current = voiceInput.cancel;
    handleVoiceInputStartRef.current = handleVoiceInputStart;
    disabledRef.current = composerEditorLocked;
    disableAutofocusRef.current = disableAutofocus;
    focusOnStorageKeyChangeRef.current = focusOnStorageKeyChange;
  }, [
    composerEditorLocked,
    disableAutofocus,
    focusOnStorageKeyChange,
    handleVoiceInputStart,
    handleVoiceInputStopWithRefinement,
    voiceInput.cancel,
    voiceInput.getState,
    voiceInput.handleUndoKeyDown,
    voiceInput.prepare,
    voiceInput.state,
  ]);

  useEffect(() => {
    const clearPressTimer = () => {
      const press = voiceShortcutPressRef.current;
      if (!press?.timer) return;
      window.clearTimeout(press.timer);
      press.timer = null;
    };

    const isComposerEnterTarget = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return false;
      const editorElement = editorRef.current?.view.dom;
      return !!(editorElement?.contains(target) || sendButtonRef.current?.contains(target));
    };
    const isVoiceInputEnterTarget = (target: EventTarget | null) => {
      if (isComposerEnterTarget(target)) return true;
      if (!target || target === document.body || target === document.documentElement) {
        return true;
      }
      return false;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const currentState = voiceInputStateRef.current;
      // 预览浮层（图片 / 视频 / 3D / 文档 / Mermaid / Diff 等）/ 权限菜单 / 确认框是当前顶层交互面，
      // 应先消费 Esc；它们的 handler 注册在 document 或组件层，晚于本 window capture handler 执行。
      if (
        event.key === 'Escape' &&
        (isVimHintsActive() ||
          hasOpenLightboxLayer() || (
          event.target instanceof Element &&
          event.target.closest('[role="alertdialog"], [data-morph-side]')
        ))
      ) {
        return;
      }
      const platform = window.electronAPI?.platform;
      if (event.key === 'Escape' && !event.repeat && !event.isComposing) {
        const voiceOwnsCurrentComposer =
          voiceOwnerStorageKeyRef.current === undefined ||
          voiceOwnerStorageKeyRef.current === storageKeyForDraftRef.current;
        if (
          voiceOwnsCurrentComposer &&
          (currentState === 'listening' ||
            currentState === 'submitting' ||
            currentState === 'refining')
        ) {
          event.preventDefault();
          clearPressTimer();
          voiceShortcutPressRef.current = null;
          void voiceInputCancelRef.current();
          return;
        }
      }

      const sendShortcutPreference = getComposerSendShortcutPreference();
      const editorForEnter = editorRef.current;
      const enterIntent = resolveComposerEnterIntent(event, sendShortcutPreference, {
        turnRunning: showStopButtonRef.current,
        queuePaused: hasPausedQueueRef.current,
        platform,
        followUpBehavior: getComposerFollowUpBehavior(),
        alternateOnModifier: canSteerRunningTurnRef.current,
        multiline:
          event.key === 'Enter' &&
          sendShortcutPreference === 'smart' &&
          isSmartComposerDraftMultiline({
            doc: editorForEnter && !editorForEnter.isDestroyed ? editorForEnter.state.doc : null,
            voiceBusyOnCurrentComposer: voiceBusyOnCurrentComposerRef.current,
            voiceDraftText: voiceDraftTextRef.current,
          }),
      });
      const isModifiedEnter = hasComposerModifier(event, platform);
      if (
        isComposerEnterTarget(event.target) &&
        isModifiedEnter &&
        (enterIntent === 'queue' || enterIntent === 'steer') &&
        currentState !== 'listening'
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (panelBridgeRef.current?.captureKey(event)) return;
        clearPressTimer();
        voiceShortcutPressRef.current = null;
        void voiceInputStopAndSendRef.current(enterIntent);
        return;
      }

      // This window capture listener runs before Tiptap's palette bridge. While
      // listening, preserve the editor's normal priority: Enter first selects
      // or dismisses the open palette instead of stopping voice and sending the
      // unresolved slash query.
      if (
        currentState === 'listening' &&
        isComposerEnterTarget(event.target) &&
        (enterIntent === 'queue' || enterIntent === 'steer') &&
        panelBridgeRef.current?.captureKey(event)
      ) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (
        currentState === 'listening' &&
        voiceInputCanStopAndSendRef.current &&
        isVoiceInputEnterTarget(event.target) &&
        (enterIntent === 'queue' || enterIntent === 'steer') &&
        !isVoiceInputShortcutMatch(event, voiceShortcutRef.current)
      ) {
        event.preventDefault();
        event.stopPropagation();
        clearPressTimer();
        voiceShortcutPressRef.current = null;
        void voiceInputStopAndSendRef.current(enterIntent);
        return;
      }

      const shortcut = voiceShortcutRef.current;
      if (!shortcut || event.repeat || event.isComposing) return;
      if (!isVoiceInputShortcutMatch(event, shortcut)) return;
      if (disabledRef.current || !editorRef.current || editorRef.current.isDestroyed) return;

      if (isVoiceInputIdleLike(currentState) && !editorRef.current.isFocused) {
        // Editor not focused: don't act on the shortcut here, but still
        // consume the event so the matched key combo doesn't leak as a
        // character into whatever other input is focused.
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (currentState === 'submitting' || currentState === 'refining') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      if (
        performance.now() - globalVoiceShortcutStartHandledAtRef.current <
        VOICE_INPUT_SHORTCUT_DEDUPE_MS
      ) {
        return;
      }
      localVoiceShortcutHandledAtRef.current = performance.now();
      if (voiceShortcutActionInFlightRef.current) return;
      voiceShortcutActionInFlightRef.current = true;
      window.setTimeout(() => {
        voiceShortcutActionInFlightRef.current = false;
      }, 120);

      if (currentState === 'listening') {
        if (voiceShortcutPressRef.current) return;
        void voiceInputStopRef.current();
        return;
      }

      if (voiceShortcutPressRef.current) return;
      const press = {
        shortcut,
        longPress: false,
        timer: null as number | null,
      };
      press.timer = window.setTimeout(() => {
        press.longPress = true;
        press.timer = null;
      }, VOICE_INPUT_LONG_PRESS_MS);
      voiceShortcutPressRef.current = press;
      void handleVoiceInputStartRef.current();
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      const press = voiceShortcutPressRef.current;
      const releaseCurrentPress = Boolean(
        press && isVoiceInputShortcutRelease(event, press.shortcut),
      );
      if (!press || !releaseCurrentPress) return;

      event.preventDefault();
      event.stopPropagation();
      clearPressTimer();
      voiceShortcutPressRef.current = null;
      if (press.longPress) {
        void voiceInputStopRef.current();
      }
    };

    const handleWindowBlur = () => {
      const press = voiceShortcutPressRef.current;
      if (!press) return;
      clearPressTimer();
      voiceShortcutPressRef.current = null;
      if (press.longPress) {
        void voiceInputStopRef.current();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      clearPressTimer();
      voiceShortcutPressRef.current = null;
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, []);

  // 长按输入框语音输入默认开启，手动配置可关闭；麦克风未授权时长按与提示都不生效。按住鼠标
  // 左键不动片刻即开始录音,松开结束。按下由输入框的 onMouseDown 接入(要读
  // detail 才能排除双击);移动/松开挂在 window 上。真正开始录音后再指针捕获,
  // 拖出窗口松开也能停;等待期间不捕获,免得打断选字。
  const composerLongPressVoiceInputEnabled = voiceInputSettings.composerLongPressEnabled;
  const [composerVoiceHovered, setComposerVoiceHovered] = useState(false);
  const [composerVoiceHoverHintReady, setComposerVoiceHoverHintReady] = useState(false);
  useEffect(() => {
    setComposerVoiceHoverHintReady(false);
    if (!composerVoiceHovered) return;
    const timer = setTimeout(() => setComposerVoiceHoverHintReady(isComposerLongPressVoiceReady()), 500);
    return () => clearTimeout(timer);
  }, [composerVoiceHovered]);
  const [composerVoiceHolding, setComposerVoiceHolding] = useState(false);
  const [voiceButtonHolding, setVoiceButtonHolding] = useState(false);
  const composerLongPressGestureRef = useRef<ComposerLongPressVoiceGesture | null>(null);
  const armComposerLongPressCaptureRef = useRef<((pointerId: number, target: Element) => void) | null>(
    null,
  );
  useEffect(() => {
    if (!composerLongPressVoiceInputEnabled) return;
    let capture: { pointerId: number; target: Element } | null = null;
    let selectionLockTarget: HTMLElement | null = null;
    const clearSelectionLock = () => {
      selectionLockTarget?.removeAttribute('data-voice-holding');
      selectionLockTarget = null;
    };
    // pointerup is followed by mouseup/click and asynchronous selectionchange.
    // Keep protecting this gesture until the next user input, not a timeout
    // that could expire before Chromium finishes dispatching those events.
    const handleNextInput = () => {
      if (!gesture.isHolding()) clearSelectionLock();
    };
    const preventReleaseClick = (event: MouseEvent) => {
      if (!selectionLockTarget || gesture.isHolding()) return;
      if (event.detail === 0) {
        clearSelectionLock();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };

    const handleLostPointerCapture = (event: Event) => {
      if (!(event instanceof PointerEvent)) return;
      if (!capture || event.pointerId !== capture.pointerId) return;
      gesture.release();
    };

    const releaseCapture = () => {
      if (!capture) return;
      const current = capture;
      capture = null;
      current.target.removeEventListener('lostpointercapture', handleLostPointerCapture);
      if (current.target.hasPointerCapture(current.pointerId)) {
        try {
          current.target.releasePointerCapture(current.pointerId);
        } catch {
          // 指针已经抬起或捕获已被系统清掉。
        }
      }
    };

    const gesture = createComposerLongPressVoiceGesture({
      getState: () => voiceInputGetStateRef.current(),
      prepare: () => voiceInputPrepareRef.current?.(),
      onHoldWarmup: () => {
        const bridge = window.electronAPI?.voiceInput;
        if (!bridge?.prewarmOnPress) return;
        const { language, refinementEnabled } = voiceInputSettingsRef.current;
        void bridge.prewarmOnPress({ sourceLanguage: language, refinementEnabled }).catch(() => undefined);
        return () => {
          void bridge.discardPressPrewarm?.().catch(() => undefined);
        };
      },
      start: () => handleVoiceInputStartRef.current(),
      stop: () => voiceInputStopRef.current(),
      onHoldStart: () => {
        setComposerVoiceHolding(true);
        selectionLockTarget = editorRef.current?.view.dom ?? null;
        selectionLockTarget?.setAttribute('data-voice-holding', 'true');
        if (!capture) return;
        try {
          capture.target.setPointerCapture(capture.pointerId);
          capture.target.addEventListener('lostpointercapture', handleLostPointerCapture);
        } catch {
          capture = null;
        }
      },
      onHoldEnd: () => {
        setComposerVoiceHolding(false);
        // Restore hit-testing for the next press immediately; only the
        // selectionchange/click guard needs to outlive this release.
        selectionLockTarget?.removeAttribute('data-voice-holding');
        releaseCapture();
      },
    });
    composerLongPressGestureRef.current = gesture;
    armComposerLongPressCaptureRef.current = (pointerId, target) => {
      capture = { pointerId, target };
    };

    const handlePointerMove = (event: PointerEvent) => {
      // 按住录音时鼠标还是按下的,Chromium 会拿 move 继续拖选文字;取消默认
      // 行为,说话时挪动鼠标不会拉出一片选区。
      if (gesture.isHolding()) {
        event.preventDefault();
        return;
      }
      gesture.move({ x: event.clientX, y: event.clientY });
    };
    const handleLeftButtonRelease = (event: PointerEvent | MouseEvent) => {
      if (event.button !== 0) return;
      if (selectionLockTarget) event.preventDefault();
      gesture.release();
      // 没到时长就松开时不会走 onHoldEnd，但仍要清掉按下时记下的 pointerId。
      releaseCapture();
    };
    const handleAbort = () => {
      gesture.release();
      releaseCapture();
      clearSelectionLock();
    };
    // pointermove.preventDefault() does not suppress Chromium's compatibility
    // mouse events or native selection/drag defaults after mousedown.
    const preventHeldSelection = (event: Event) => {
      if (selectionLockTarget) event.preventDefault();
    };
    // mousedown has already started Chromium's selection gesture before the
    // hold timer fires. Cancelling later move/selectstart events alone cannot
    // guarantee it stops. Keep the DOM selection at the editor's current
    // insertion range before ProseMirror observes native selection changes.
    // Read the current state each time so streamed dictation can move it.
    const preserveHeldSelection = (event: Event) => {
      if (!selectionLockTarget) return;
      const current = editorRef.current;
      if (!current || current.isDestroyed) return;
      const selection = current.view.dom.ownerDocument.getSelection();
      if (!selection?.anchorNode || !current.view.dom.contains(selection.anchorNode)) return;
      const anchor = current.view.domAtPos(current.state.selection.anchor);
      const head = current.view.domAtPos(current.state.selection.head);
      if (
        selection.anchorNode === anchor.node && selection.anchorOffset === anchor.offset &&
        selection.focusNode === head.node && selection.focusOffset === head.offset
      ) return;
      event.stopImmediatePropagation();
      selection.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
    };
    const handleDragStart = (event: Event) => {
      if (gesture.isHolding()) event.preventDefault();
      else handleAbort();
    };
    window.addEventListener('pointermove', handlePointerMove, true);
    window.addEventListener('pointerdown', handleNextInput, true);
    window.addEventListener('mousedown', handleNextInput, true);
    window.addEventListener('keydown', handleNextInput, true);
    window.addEventListener('click', preventReleaseClick, true);
    window.addEventListener('mousemove', preventHeldSelection, true);
    window.addEventListener('selectstart', preventHeldSelection, true);
    document.addEventListener('selectionchange', preserveHeldSelection, true);
    window.addEventListener('pointerup', handleLeftButtonRelease, true);
    window.addEventListener('mouseup', handleLeftButtonRelease, true);
    window.addEventListener('pointercancel', handleAbort, true);
    // 按在已选中的文字上会进入原生拖拽,之后不再有 move / up。
    window.addEventListener('dragstart', handleDragStart, true);
    window.addEventListener('blur', handleAbort);
    return () => {
      armComposerLongPressCaptureRef.current = null;
      if (composerLongPressGestureRef.current === gesture) {
        composerLongPressGestureRef.current = null;
      }
      gesture.dispose();
      releaseCapture();
      clearSelectionLock();
      window.removeEventListener('pointermove', handlePointerMove, true);
      window.removeEventListener('pointerdown', handleNextInput, true);
      window.removeEventListener('mousedown', handleNextInput, true);
      window.removeEventListener('keydown', handleNextInput, true);
      window.removeEventListener('click', preventReleaseClick, true);
      window.removeEventListener('mousemove', preventHeldSelection, true);
      window.removeEventListener('selectstart', preventHeldSelection, true);
      document.removeEventListener('selectionchange', preserveHeldSelection, true);
      window.removeEventListener('pointerup', handleLeftButtonRelease, true);
      window.removeEventListener('mouseup', handleLeftButtonRelease, true);
      window.removeEventListener('pointercancel', handleAbort, true);
      window.removeEventListener('dragstart', handleDragStart, true);
      window.removeEventListener('blur', handleAbort);
    };
  }, [composerLongPressVoiceInputEnabled, storageKey]);

  const handleComposerLongPressPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const current = editorRef.current;
    if (!current || current.isDestroyed || !(event.target instanceof Element)) return;
    if (
      !current.view.dom.contains(event.target) &&
      !isComposerBlankPointerTarget(event.target, event.currentTarget, current.view.dom, event)
    ) return;
    armComposerLongPressCaptureRef.current?.(event.pointerId, event.currentTarget);
  }, []);

  const handleComposerLongPressMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const gesture = composerLongPressGestureRef.current;
    if (!gesture) return;
    // 只认单击左键:修饰键点击是扩选/多光标,双击后按住是按词拖选。
    if (event.button !== 0 || event.detail > 1) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    if (disabledRef.current || composerMutationLockedRef.current) return;
    const editorInstance = editorRef.current;
    if (!editorInstance || editorInstance.isDestroyed) return;
    const editorElement = editorInstance.view.dom;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (
      !editorElement.contains(target) &&
      !isComposerBlankPointerTarget(target, event.currentTarget, editorElement, event)
    ) return;
    // 提及 / 粘贴文本 / 引用这类 chip 自带点击与拖拽行为,不在上面起手。
    const atom = target.closest('[contenteditable="false"]');
    if (atom && atom !== editorElement && editorElement.contains(atom)) return;
    if (!isComposerLongPressVoiceReady()) return;
    gesture.press({ x: event.clientX, y: event.clientY });
  }, []);

  useEffect(() => {
    return window.electronAPI.voiceInput.onGlobalShortcutTrigger((payload) => {
      if (disabledRef.current || !editorRef.current || editorRef.current.isDestroyed) return;

      const currentState = voiceInputStateRef.current;
      if (isVoiceInputIdleLike(currentState) && !editorRef.current.isFocused) return;
      if (payload?.id) {
        window.electronAPI.voiceInput.claimGlobalShortcutTrigger(payload.id);
      }
      const phase = payload?.phase;
      if (
        (phase === 'tap' || phase === 'end') &&
        globalVoiceShortcutSuppressReleaseFromLocalRef.current
      ) {
        globalVoiceShortcutSuppressReleaseFromLocalRef.current = false;
        return;
      }
      if (
        performance.now() - localVoiceShortcutHandledAtRef.current <
        VOICE_INPUT_SHORTCUT_DEDUPE_MS
      ) {
        if (phase === 'start') {
          globalVoiceShortcutSuppressReleaseFromLocalRef.current = true;
        }
        return;
      }
      if (phase === 'start') {
        voiceShortcutSuppressNextReleaseRef.current = false;
        globalVoiceShortcutStartHandledAtRef.current = performance.now();
      }
      if ((phase === 'tap' || phase === 'end') && voiceShortcutSuppressNextReleaseRef.current) {
        voiceShortcutSuppressNextReleaseRef.current = false;
        voiceShortcutStartedFromPressRef.current = false;
        return;
      }
      if (currentState === 'submitting' || currentState === 'refining') return;

      if (phase === 'tap') {
        if (voiceShortcutStartedFromPressRef.current) {
          voiceShortcutStartedFromPressRef.current = false;
          return;
        }
        if (voiceShortcutActionInFlightRef.current) return;
        if (currentState !== 'listening') return;
        voiceShortcutActionInFlightRef.current = true;
        voiceShortcutStopAfterStartRef.current = false;
        void voiceInputStopRef.current().finally(() => {
          window.setTimeout(() => {
            voiceShortcutActionInFlightRef.current = false;
          }, 120);
        });
        return;
      }

      if (phase === 'end') {
        voiceShortcutStartedFromPressRef.current = false;
        if (voiceShortcutActionInFlightRef.current) {
          voiceShortcutStopAfterStartRef.current = true;
          return;
        }
        if (currentState !== 'listening') return;
        voiceShortcutActionInFlightRef.current = true;
        voiceShortcutStopAfterStartRef.current = false;
        void voiceInputStopRef.current().finally(() => {
          window.setTimeout(() => {
            voiceShortcutActionInFlightRef.current = false;
          }, 120);
        });
        return;
      }

      if (phase === 'start' && !isVoiceInputIdleLike(currentState)) {
        voiceShortcutStartedFromPressRef.current = false;
        if (currentState === 'listening') {
          voiceShortcutSuppressNextReleaseRef.current = true;
          if (voiceShortcutActionInFlightRef.current) return;
          voiceShortcutActionInFlightRef.current = true;
          voiceShortcutStopAfterStartRef.current = false;
          void voiceInputStopRef.current().finally(() => {
            window.setTimeout(() => {
              voiceShortcutActionInFlightRef.current = false;
            }, 120);
          });
        }
        return;
      }

      if (voiceShortcutActionInFlightRef.current) return;
      voiceShortcutActionInFlightRef.current = true;
      voiceShortcutStartedFromPressRef.current = phase === 'start';
      const releaseInFlight = () => {
        window.setTimeout(() => {
          voiceShortcutActionInFlightRef.current = false;
          // 启动已改为同步 claim,排队的「松开即停」可能在 claim 完成后才被
          // 登记;锁释放时兜底消费一次,避免短按快松后麦克风一直开着。
          if (voiceShortcutStopAfterStartRef.current) {
            voiceShortcutStopAfterStartRef.current = false;
            void voiceInputStopRef.current().catch(() => undefined);
          }
        }, 120);
      };

      if (currentState === 'listening') {
        void voiceInputStopRef.current().finally(releaseInFlight);
        return;
      }

      void Promise.resolve(handleVoiceInputStartRef.current())
        .then((claimed) => {
          // start 同步 claim 后立刻返回;这次没占到录音就不代它停别人的。
          if (claimed === false) return;
          if (!voiceShortcutStopAfterStartRef.current) return;
          voiceShortcutStopAfterStartRef.current = false;
          return voiceInputStopRef.current();
        })
        .catch(() => {
          voiceShortcutStopAfterStartRef.current = false;
        })
        .finally(releaseInFlight);
    });
  }, []);

  // While dictation holds the editor read-only the native caret disappears;
  // the decoration renders a mic-shaped caret at the insertion point instead
  // (listening = animated level bars, submitting/refining = spinner).
  const showVoiceProcessing = useVoiceProcessingIndicator(voiceInput.state);
  const voiceCaretState: VoiceInputCaretState | null = !voiceBusyOnCurrentComposer
    ? null
    : voiceInput.isListening
      ? 'listening'
      : voiceInput.isBusy
        ? showVoiceProcessing ? 'processing' : 'stopping'
        : null;

  useEffect(() => {
    setVoiceInputDraftDecoration(
      editor,
      voiceBusyOnCurrentComposer ? voiceInput.draftText : '',
      voiceBusyOnCurrentComposer ? voiceInput.draftSource : null,
      voiceBusyOnCurrentComposer ? voiceInput.draftRange : null,
      voiceCaretState,
    );
    // Caret-only (no draft text yet) must also stay visible: the insertion
    // point can sit outside the viewport when the composer is scrolled.
    if (voiceBusyOnCurrentComposer && (voiceInput.draftText || voiceCaretState)) {
      requestAnimationFrame(() => {
        if (editor) scrollVoiceInputDraftEndIntoView(editor);
      });
    }
  }, [
    editor,
    voiceBusyOnCurrentComposer,
    voiceCaretState,
    voiceInput.draftRange,
    voiceInput.draftSource,
    voiceInput.draftText,
  ]);

  // Route changes such as Chat -> Settings unmount the composer immediately.
  // Draft snapshot + detached-voice arm run in the earlier effect declared
  // before useVoiceInput, so React 19 cleanup arms persist first.

  // ── composer-draft-per-session: restore on storageKey change ────────
  // Whenever the parent switches `storageKey` (= `draftKey ?? sessionId`),
  // swap the editor's content to that key's saved draft (or empty if none).
  // The `useAttachments` hook handles the attachments half; this handles the
  // text half.
  //
  // Guard against onUpdate recursion via `isRestoringRef` — Tiptap's
  // setContent fires onUpdate, which would otherwise re-write the draft
  // we just restored.
  //
  // Also fires once when `editor` first becomes non-null (mount), to
  // hydrate the initial key's draft if one exists.
  useEffect(() => {
    if (!editor) return;
    const dataOwnerAtTransition = getDataOwnerGeneration();
    latestStorageKeyRef.current = storageKey;
    const prevEditorKey = editorStorageKeyRef.current;
    const storageKeyFocusAnchor = document.activeElement;
    // Skip if the editor is already aligned with this storageKey.
    // (Possible when only `editor` flipped to non-null but the key
    // was already current.)
    if (prevEditorKey === storageKey) {
      storageKeyTransitionRecoveryRef.current = null;
      // First-mount hydration path: the editor just became available for
      // the *current* storageKey — check the store once.
      // We detect "first-mount" by an editorStorageKeyRef that matches the
      // initial key AND an empty editor. If the editor already has content
      // (e.g. user typed before this effect ran in StrictMode), we leave it
      // alone.
      if (storageKey !== undefined) {
        const draft = getComposerDraft(storageKey);
        // 判空同外部草稿订阅:草稿正文可能是「空文档 JSON」而不是 undefined。此时
        // 编辑器本来就是空的,setContent 只会原地重建 doc(replace(0, size)),把按
        // 位置存活的状态(语音插入点、草稿装饰锚点)推到 block 边界上。此前把
        // voiceInput.isBusy 放进依赖时,录音开始与结束各会重跑一次——新建对话页的
        // 草稿键固定、常留着一份空正文,于是上屏文字前凭空多出一个空行。
        const draftDocument = draft?.text && tiptapDocHasContent(draft.text) ? draft.text : null;
        if (draftDocument && composerDocIsEmpty(editor.state.doc)) {
          isRestoringRef.current = true;
          try {
            editor.commands.setContent(normalizeRestoredComposerDraft(draftDocument));
          } finally {
            isRestoringRef.current = false;
          }
        }
      }
      editorStorageKeyRef.current = storageKey;
      storageKeyForDraftRef.current = storageKey;
      editorDataOwnerRef.current = dataOwnerAtTransition;
      // composer-draft-mount-race 修复 (issue #40):放行后续 onUpdate 写 store。
      hasHydratedRef.current = true;
      setComposerHydrationGeneration((generation) => generation + 1);
      if (
        focusOnStorageKeyChangeRef.current &&
        !disableAutofocusRef.current &&
        !disabledRef.current
      ) {
        window.requestAnimationFrame(() => {
          if (editor.isDestroyed || !editor.isEditable) return;
          if (latestStorageKeyRef.current !== storageKey) return;
          if (hasFocusMovedToInteractiveElement(storageKeyFocusAnchor, editor.view.dom)) return;
          editor.commands.focus('end');
        });
      }
      return;
    }

    const transitionSeq = storageKeyTransitionSeqRef.current + 1;
    storageKeyTransitionSeqRef.current = transitionSeq;
    const transitionRecovery = prevEditorKey
      ? getOrCreateRemoteOptimisticTransitionCheckpoint(
          storageKeyTransitionRecoveryRef.current,
          prevEditorKey,
        )
      : null;
    storageKeyTransitionRecoveryRef.current = transitionRecovery;
    const recoveryCheckpoint = transitionRecovery?.checkpoint ?? null;
    draftSaveSchedulerRef.current?.flush();
    const saveCurrentEditorDraft = () => {
      if (!prevEditorKey) return;
      if (!hasHydratedRef.current) return;
      const existing = getComposerDraft(prevEditorKey);
      const hasText = !isEditorEmpty(editor);
      if (!hasText && !existing) return;
      saveComposerTextAfterAsyncTransition(prevEditorKey, editor.getJSON(), recoveryCheckpoint!);
    };

    const cancelled = false;
    const isCurrentTransition = () =>
      !cancelled &&
      !editor.isDestroyed &&
      isDataOwnerGenerationCurrent(dataOwnerAtTransition) &&
      storageKeyTransitionSeqRef.current === transitionSeq &&
      latestStorageKeyRef.current === storageKey;

    const restoreNextDraft = () => {
      if (!isCurrentTransition()) return;
      isRestoringRef.current = true;
      try {
        const draft = storageKey !== undefined ? getComposerDraft(storageKey) : undefined;
        restoreComposerDocument(
          editor,
          draft?.text ? normalizeRestoredComposerDraft(draft.text) : undefined,
          voiceInputBusyRef.current || voiceDraftTextRef.current.length > 0,
        );
      } finally {
        isRestoringRef.current = false;
      }
      editorStorageKeyRef.current = storageKey;
      storageKeyForDraftRef.current = storageKey;
      editorDataOwnerRef.current = dataOwnerAtTransition;
      storageKeyTransitionRecoveryRef.current = null;
      hasHydratedRef.current = true;
      setComposerHydrationGeneration((generation) => generation + 1);

      // Reset history-browse bookkeeping when switching sessions —
      // arrow-key history was relative to the previous session.
      historyIndexRef.current = -1;
      hydratedHistoryDocumentRef.current = null;
      draftRef.current = null;

      if (!focusOnStorageKeyChangeRef.current) return;
      if (disableAutofocusRef.current || disabledRef.current) return;
      window.requestAnimationFrame(() => {
        if (!isCurrentTransition()) return;
        if (!focusOnStorageKeyChangeRef.current) return;
        if (disableAutofocusRef.current || disabledRef.current) return;
        if (editor.isDestroyed || !editor.isEditable) return;
        if (hasFocusMovedToInteractiveElement(storageKeyFocusAnchor, editor.view.dom)) return;
        editor.commands.focus('end');
      });
    };

    const pendingStopAndSend = voiceInputStopAndSendPromiseRef.current;
    const wasBusyWithoutSend = !pendingStopAndSend && voiceInputBusyRef.current;
    const submittedAtSwitch = wasBusyWithoutSend ? voiceInput.getLastSubmittedText().trim() : '';
    const unlandedPreview =
      wasBusyWithoutSend && !submittedAtSwitch ? voiceDraftTextRef.current.trim() : '';
    const voiceOwnerKey = voiceOwnerStorageKeyRef.current ?? prevEditorKey;
    if ((pendingStopAndSend || voiceInputBusyRef.current) && prevEditorKey && voiceOwnerKey) {
      const existingFreeze = frozenVoiceSendRef.current;
      if (
        prevEditorKey === voiceOwnerKey &&
        (!existingFreeze || existingFreeze.sourceStorageKey === voiceOwnerKey)
      ) {
        const sourceDraft = getComposerDraft(prevEditorKey);
        frozenVoiceSendRef.current = {
          kind: pendingStopAndSend ? 'send' : 'persist',
          sourceStorageKey: voiceOwnerKey,
          serialized: serializeEditorContent(editor),
          attachments: [...(sourceDraft?.attachments ?? [])],
          comments: [...(sourceDraft?.browserComments ?? browserCommentsRef.current)],
        };
      }
    }

    // storageKey actually changed — swap the editor's content immediately so
    // the next task never paints the previous session's listening/refining text.
    saveCurrentEditorDraft();
    restoreNextDraft();
    // Destination task must stay editable. If we land back on a task whose send
    // is still awaiting onSend, restore that task's send lock so the button
    // stays disabled instead of silently dropping the next click. Typing stays
    // locked until that send has actually cleared the click-time draft.
    const nextSendKey = storageKey ?? sessionId ?? '__draft__';
    const nextSendInFlight = dispatchSendInFlightKeysRef.current.has(nextSendKey);
    const nextSendCleared = dispatchSendClearedKeysRef.current.has(nextSendKey);
    setSendDispatchInFlight(nextSendInFlight);
    setAllowTypeDuringSend(nextSendInFlight && nextSendCleared);
    if (wasBusyWithoutSend && prevEditorKey && prevEditorKey === voiceOwnerKey) {
      const sourceKey = prevEditorKey;
      const persistDetachedVoice = (previousVoiceText: string, nextVoiceText: string) => {
        if (!nextVoiceText) return;
        const existing = getComposerDraft(sourceKey);
        saveComposerDraft(
          sourceKey,
          {
            text: mergeDetachedVoiceTextIntoDocument(
              existing?.text,
              previousVoiceText,
              nextVoiceText,
            ),
            attachments: existing?.attachments ?? [],
            quotes: existing?.quotes ?? [],
            browserComments: existing?.browserComments ?? [],
            ...(existing?.builtInSkillIntent ? { builtInSkillIntent: existing.builtInSkillIntent } : {}),
            ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
            ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
          },
          { silent: latestStorageKeyRef.current !== sourceKey },
        );
      };
      // Submitted text is already in the editor snapshot. Only persist a
      // still-ghost listening preview, then upgrade it after stop/refine.
      if (unlandedPreview) persistDetachedVoice('', unlandedPreview);
      void (async () => {
        try {
          await voiceInputStopRef.current({ waitForRefinement: true });
        } catch {
          const submitted = voiceInput.getLastSubmittedText().trim();
          if (submitted && unlandedPreview) persistDetachedVoice(unlandedPreview, submitted);
          return;
        }
        const submitted = voiceInput.getLastSubmittedText().trim();
        const refined = voiceInput.getLastRefinement()?.refinedText.trim() ?? '';
        const nextVoice = refined || submitted;
        if (!nextVoice) return;
        persistDetachedVoice(unlandedPreview || submittedAtSwitch, nextVoice);
      })();
    }
  }, [editor, storageKey]);

  // A shortcut can arrive before the session gate, editor or draft is ready.
  // Focus only this hydrated editor. Native typing then uses its normal draft path.
  const consumedShortcutFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!shortcutFocusKey || consumedShortcutFocus.current === shortcutFocusKey ||
        !editor || editor.isDestroyed || composerTypingLocked || !editor.isEditable ||
        !hasHydratedRef.current || editorStorageKeyRef.current !== storageKey) return;
    consumedShortcutFocus.current = shortcutFocusKey;
    editor.view.focus();
  }, [shortcutFocusKey, editor, composerTypingLocked, storageKey, composerHydrationGeneration]);

  // A focus request from the owner (see the `focusRequest` prop). The caret goes back to where
  // it was; an editor that already has focus (mid IME composition included) is left alone.
  const focusRequestRef = useRef(focusRequest);
  useEffect(() => {
    if (focusRequestRef.current === focusRequest) return;
    focusRequestRef.current = focusRequest;
    if (focusRequest == null || !editor || editor.isDestroyed || !editor.isEditable || editor.isFocused) return;
    editor.commands.focus();
  }, [editor, focusRequest]);

  // ── External draft writes for the CURRENT session (e.g. rewind / fork
  // pre-fill called saveComposerDraft from outside) ──
  // The restore-on-sessionId-change effect above only fires when sessionId
  // toggles; a same-session draft overwrite (rewind in place) needs a separate
  // notification to force-setContent. composerDraftStore notifies subscribers
  // for non-silent writes; ChatInput's own keystroke writes pass `silent:true`
  // so they don't loop back.
  useEffect(() => {
    if (!editor || !storageKey) return;
    const dataOwnerAtSubscription = editorDataOwnerRef.current;
    return subscribeComposerDraft(storageKey, () => {
      // Owner id only: this subscription lives as long as the editor, and the
      // draft store is namespaced by owner id, not generation. Gating on the
      // exact generation made "add selection to chat" / rewind pre-fill silently
      // stop reaching the editor after the first same-owner token refresh.
      if (!isDataOwnerIdCurrent(dataOwnerAtSubscription)) return;
      const draft = getComposerDraft(storageKey);
      if (!draft) return;
      const nextBrowserComments = [...(draft.browserComments ?? [])];
      browserCommentsRef.current = nextBrowserComments;
      setBrowserComments(nextBrowserComments);
      // 同值外部写入不做全量 setContent,避免把用户停在中段的光标弹到末尾、
      // 打断 IME 组合。appendQuoteToDraft 会改变正文文档,自然走下方 setContent。
      // 空草稿在存储里可能是 `{doc:[空 paragraph]}` 而不是 undefined,而右侧对
      // "编辑器为空"一律折叠成 null。两侧判空口径必须一致,否则每次外部草稿通知都
      // 会拿一份空文档整段 setContent:doc 被原地重建,所有按位置存活的状态(语音
      // 草稿锚点等)被迫跨整篇映射(#720 后语音录音时首行多一个空行的成因)。
      const draftDocument = normalizeRestoredComposerDraft(draft.text);
      const normalizedDraftText =
        draftDocument && tiptapDocHasContent(draftDocument) ? draftDocument : null;
      const textUnchanged =
        JSON.stringify(normalizedDraftText) ===
        JSON.stringify(composerDocIsEmpty(editor.state.doc) ? null : editor.getJSON());
      if (textUnchanged) {
        if (!editor.isFocused) editor.commands.focus();
        return;
      }
      isRestoringRef.current = true;
      try {
        if (normalizedDraftText) {
          editor.commands.setContent(normalizedDraftText);
          editor.commands.focus('end');
        } else {
          editor.commands.clearContent();
        }
      } finally {
        isRestoringRef.current = false;
      }
    });
  }, [editor, storageKey]);

  // Plugin page routed entry: wait until the editor has hydrated its existing
  // draft, then reuse the exact same insertion/focus path as the in-composer
  // `$` / `+` selectors. This preserves body text and replaces an existing
  // Plugin command instead of treating the command as prefilled plain text.
  useEffect(() => {
    if (!editor || !storageKey || !hasHydratedRef.current) return;
    const draft = getComposerDraft(storageKey);
    if (!draft) return;

    if (draft.pendingGhostId) {
      const ghost = findInstalledGhostByInstanceId(ghostsForCommand, draft.pendingGhostId);
      if (!ghost) return;
      saveComposerDraft(
        storageKey,
        {
          ...draft,
          pendingGhostId: undefined,
          focusAtEnd: false,
        },
        { silent: true },
      );
      placeGhostAtComposerStart(editor, ghost, ghostsForCommand);
      return;
    }

    if (!draft.focusAtEnd) return;
    saveComposerDraft(
      storageKey,
      {
        ...draft,
        focusAtEnd: false,
      },
      { silent: true },
    );
    focusComposerEndNextFrame(editor);
  }, [editor, ghostsForCommand, storageKey, deviceLinkDeviceId, remoteHostId]);

  // browser-comment-chip:挂载 / 会话切换时从草稿恢复评论胶囊。
  useEffect(() => {
    if (!storageKey) {
      browserCommentsRef.current = [];
      setBrowserComments([]);
      return;
    }
    const draft = getComposerDraft(storageKey);
    const nextBrowserComments = [...(draft?.browserComments ?? [])];
    browserCommentsRef.current = nextBrowserComments;
    setBrowserComments(nextBrowserComments);
  }, [storageKey]);

  /** browser-comment-chip:按 id 删除单条 / 清空全部评论。同步镜像 state 与
   *  草稿事实源(silent——自己写自己)。**丢弃即清缓存**:评论截图是
   *  `image-cache:from-buffer` 的会话私有文件、仅被该草稿条目引用,chip 被
   *  丢弃后 UI 再无入口,不清会一直躺到会话删除(发送成功的路径不走这里,
   *  消息接管截图所有权,post-send 只 setBrowserComments([]) 不清缓存)。
   *  页面上的常驻 marker 不即时联动(guest overlay 生命周期独立),由下一次
   *  截图前的 validMarkerNumbers 对账剪除。 */
  const updateBrowserComments = useCallback(
    (next: BrowserCommentDraftItem[]) => {
      browserCommentsRef.current = next;
      setBrowserComments(next);
      if (storageKey) {
        const existing = getComposerDraft(storageKey);
        saveComposerDraft(
          storageKey,
          {
            text: existing?.text ?? null,
            attachments: existing?.attachments ?? [],
            quotes: existing?.quotes ?? [],
            browserComments: next,
            ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
            ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
          },
          { silent: true },
        );
      }
    },
    [storageKey],
  );
  /** 丢弃若干评论条目:草稿更新 + best-effort 清理其截图缓存文件。 */
  const discardBrowserComments = useCallback(
    (next: BrowserCommentDraftItem[], discarded: BrowserCommentDraftItem[]) => {
      updateBrowserComments(next);
      const urls = discarded
        .map((c) => c.screenshot.url)
        .filter((u): u is string => typeof u === 'string' && u.length > 0);
      if (urls.length > 0) {
        // 清理失败无害(文件残留至会话删除,与修复前同等行为),不阻塞交互。
        void window.electronAPI.cleanupCachedImages(urls).catch(() => undefined);
      }
    },
    [updateBrowserComments],
  );
  const clearBrowserComments = useCallback(() => {
    discardBrowserComments([], browserCommentsRef.current);
  }, [discardBrowserComments]);
  const removeBrowserComment = useCallback(
    (id: string) => {
      const current = browserCommentsRef.current;
      const removed = current.filter((c) => c.id === id);
      // 单删走链修复:同元素同属性的后续注解,其 previousValue 可能采自被删
      // 条目的预览值(getComputedStyle 读到的是预览后页面),原样保留会让
      // 序列化输出"中间预览值 -> 新值",模型按不存在于源码的旧值找错目标。
      discardBrowserComments(removeBrowserCommentAndRepairChains(current, id), removed);
    },
    [discardBrowserComments],
  );

  const folderTransfers = useComposerFolderTransfers({
    scope: `${storageKey ?? sessionId ?? ''}:${deviceLinkDeviceId ?? ''}:${remoteHostId ?? ''}:${queueEditingClientId ?? ''}`,
    deviceId: deviceLinkDeviceId,
    remoteHostId,
    insert: (folderPath, folderName) => {
      if (!editor || editor.isDestroyed) return;
      appendMentionChip(editor, { kind: 'dir', label: folderName, path: folderPath });
    },
    attach: (file) => {
      latestAttachmentsRef.current = restoreFiles([file]);
    },
  });
  const hasPreparedOrPendingAttachments = hasAttachments || folderTransfers.hasPending;
  const waitForFolders = useCallback(async () => {
    if (waitingForFoldersRef.current) return false;
    if (!folderTransfers.hasPending) return true;
    waitingForFoldersRef.current = true;
    setWaitingForFolders(true);
    try {
      return await folderTransfers.wait();
    } finally {
      waitingForFoldersRef.current = false;
      setWaitingForFolders(false);
    }
  }, [folderTransfers.hasPending, folderTransfers.wait]);

  // OS folders are copied to the task's computer; task-browser mentions already
  // belong to that computer and stay references.
  useEffect(() => {
    if (!editor) return;
    if (pendingFoldersVersion === 0) return;
    const paths = consumePendingFolders();
    if (paths.length === 0) return;
    for (const pending of paths) folderTransfers.add(pending);
  }, [editor, consumePendingFolders, pendingFoldersVersion, folderTransfers.add]);

  useEffect(() => {
    if (!editor) return;
    if (pendingFileMentionsVersion === 0) return;
    const payloads = consumePendingFileMentions();
    if (payloads.length === 0) return;
    for (const payload of payloads) {
      appendMentionChip(editor, {
        kind: 'file',
        label: payload.name,
        path: payload.relPath,
      });
    }
  }, [editor, consumePendingFileMentions, pendingFileMentionsVersion]);

  // Track whether the user is interacting with a palette (mouseover) — if
  // so the blur handler should NOT auto-close, otherwise a mouse click on
  // a row gets cancelled by the blur fire.
  const panelHoverRef = useRef(false);
  const palettePanelHoverRef = useRef(false);
  const paletteTooltipHoverRef = useRef(false);
  const syncPaletteHover = useCallback(() => {
    panelHoverRef.current = palettePanelHoverRef.current || paletteTooltipHoverRef.current;
  }, []);
  const setPalettePanelHover = useCallback(
    (hovered: boolean) => {
      palettePanelHoverRef.current = hovered;
      syncPaletteHover();
    },
    [syncPaletteHover],
  );
  const setPaletteTooltipHover = useCallback(
    (hovered: boolean) => {
      paletteTooltipHoverRef.current = hovered;
      syncPaletteHover();
    },
    [syncPaletteHover],
  );

  // ── Slash / At panel state ─────────────────────────────────────────

  // Slash commands — palette refactor 后改成 loadAllCommands 一次性拉三源(desktop +
  // agent-builtin + agent-skill); 内部并发, mergeCommands 按优先级合并去重。
  const paletteAgentKind = runtimeAgentKind ?? agentKind ?? 'claude-code';
  // 插件引擎任务没有内置 Harness 身份(runtimeAgentKind 为 null)，它的命令清单不依赖 Harness，随时可读。
  const slashContextReady = !sessionId || runtimeAgentKind != null || !!pluginEngineSession;
  // Existing tasks use one authoritative snapshot. Mirrored composer state
  // catches up in an effect and otherwise scans the previous/global folder first.
  const slashWorkingDir = sessionId ? initialWorkingDir : workingDir;
  // remote session:workingDir 是远端主机路径,不能按它扫本机 skills/files。
  // slash 退化为 desktop + agent-builtin(传 null),@ 文件面板直接关闭(见 atOpen)。
  const isRemoteSession = !!remoteHostId;
  // 插件引擎在列清单的这台电脑上运行(本机，或正在远控的那台)时，`/` 列出它能展开的 Cindy 技能；
  // Agent 在另一台电脑上的任务，引擎那边没有技能来源，与首轮技能清单一致不列。
  const pluginEngineDeviceId = pluginEngineSession
    ? (pluginEngineSession.engine?.deviceId ?? pluginEngineSession.agentDeviceId ?? undefined)
    : !sessionId ? pluginEngines?.active?.deviceId : undefined;
  const pluginEngineSkillsListed = pluginEngineActive
    && (!pluginEngineDeviceId || pluginEngineDeviceId === deviceLinkDeviceId);
  const slashCommandContextKey = JSON.stringify([
    slashWorkingDir ?? null,
    slashContextReady,
    paletteAgentKind,
    isRemoteSession,
    sessionId ?? null,
    deviceLinkDeviceId ?? null,
    // 插件引擎不列内置 Harness 的命令(见下方 skipAgentCommands)；内置引擎时数组与之前逐项相同。
    ...(pluginEngineActive ? ['plugin-engine', pluginEngineSkillsListed] : []),
  ]);
  const [slashCommandLoadState, setSlashCommandLoadState] = useState<SlashCommandRosterState>({
    contextKey: '',
    status: 'loading',
    commands: EMPTY_SLASH_COMMANDS,
  });
  const [piRuntimeCommandStatus, setPiRuntimeCommandStatus] =
    useState<PiPackageCommandRuntimeStatus | null>(null);
  const slashCommandsReady = slashContextReady && isSlashCommandRosterReady(
    slashCommandLoadState,
    slashCommandContextKey,
  );
  const mergedCommands =
    slashCommandLoadState.contextKey === slashCommandContextKey
      ? slashCommandLoadState.commands
      : EMPTY_SLASH_COMMANDS;
  const planModeCommandAvailable = planModeEntry !== undefined;
  const composerSlashCommands = useMemo(
    () =>
      addPlanModeComposerCommand(
        mergedCommands,
        planModeCommandAvailable && slashCommandsReady ? t('planMode.menuItem') : null,
      ),
    [mergedCommands, planModeCommandAvailable, slashCommandsReady, t],
  );
  const slashCommandLoadSeqRef = useRef(0);
  const piRuntimeRetryRef = useRef(0);
  useEffect(
    () => () => {
      slashCommandLoadSeqRef.current += 1;
    },
    [],
  );
  const reloadSlashCommands = useCallback(
    (opts?: { forceReload?: boolean }) => {
      const seq = ++slashCommandLoadSeqRef.current;
      setSlashCommandLoadState((current) =>
        beginSlashCommandRosterLoad(current, slashCommandContextKey),
      );
      // device-link 远程会话:agent-builtin / agent-skill 从被控端读(deviceLinkDeviceId);
      // workingDir 是被控端路径；SSH remote 显式关扫描。desktop 命令始终本地。
      loadAllCommands(
        paletteAgentKind,
        slashWorkingDir,
        {
          ...opts,
          contextReady: slashContextReady,
          // 插件引擎不认内置 Harness 的命令；技能按引擎能展开的范围列出(见 pluginEngineSkillsListed)。
          skipAgentSkills: isRemoteSession || (pluginEngineActive && !pluginEngineSkillsListed),
          ...(pluginEngineActive ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
          sessionId,
          allowManagedPiPackagePreview: !isRemoteSession,
          onPiRuntimeStatus: (status) => {
            if (slashCommandLoadSeqRef.current === seq) setPiRuntimeCommandStatus(status);
          },
        },
        deviceLinkDeviceId ?? undefined,
      )
        .then((cmds) => {
          if (slashCommandLoadSeqRef.current === seq) {
            setSlashCommandLoadState({
              contextKey: slashCommandContextKey,
              status: 'ready',
              commands: cmds,
            });
          }
        })
        .catch(() => {
          if (slashCommandLoadSeqRef.current === seq) {
            setSlashCommandLoadState((current) =>
              failSlashCommandRosterLoad(current, slashCommandContextKey),
            );
          }
        });
    },
    [
      slashWorkingDir,
      slashContextReady,
      paletteAgentKind,
      isRemoteSession,
      sessionId,
      deviceLinkDeviceId,
      slashCommandContextKey,
      pluginEngineActive,
      pluginEngineSkillsListed,
    ],
  );
  useEffect(() => {
    piRuntimeRetryRef.current = 0;
    setPiRuntimeCommandStatus(null);
  }, [slashCommandContextKey]);
  useEffect(() => {
    reloadSlashCommands();
  }, [reloadSlashCommands]);

  useEffect(() => {
    return window.electronAPI.skillhub?.onLocalStateChanged?.(() => {
      void reloadSlashCommands({ forceReload: true });
    });
  }, [reloadSlashCommands]);

  useEffect(
    () =>
      window.electronAPI.maker.onPiPackagesChanged(() => {
        reloadSlashCommands({ forceReload: true });
      }),
    [reloadSlashCommands],
  );
  // Slash 指令与 $意识一致:doc 保持可逐字编辑的普通文本,完整命中当前 roster
  // 时才由 decoration 显示确认胶囊。异步 roster 刷新不进入 keystroke 热路径。
  useEffect(() => {
    const roster = buddy
      ? composerSlashCommands.map((command) => {
          const buddyLabel = buddySkillLabel(command, buddy);
          return buddyLabel ? { ...command, buddyLabel } : command;
        })
      : composerSlashCommands;
    setSlashCommandRoster(editor, roster);
  }, [editor, composerSlashCommands, buddy]);
  // 意识指令源($ 触发):复用窗口级已装意识快照,避免输入触发符时同步扫盘。
  // 目录级禁用同判:被禁用的意识不进 $ 菜单(与胶囊 / 发送期展开同源)。
  const isGhostSigil = trigger.kind === 'slash' && trigger.sigil === '$';
  const ghostCommandItems = useMemo(() => {
    if (!isGhostSigil) return [];
    return ghostsForCommand
      .filter((g) => g.enabled && g.manifest.command !== undefined)
      .map((g) => {
        const token = formatGhostCommandToken(g, ghostsForCommand)!;
        const team = typeof g.namespace === 'string' ? ` · ${ghostSourceLabels.team}` : '';
        // 同名冲突时 token 带 `/slug` 或 `/@root` 限定符:插入文本保留它供发送期消歧,
        // 菜单只显示指令词,企业实例在右侧标「团队共享」(与输入框胶囊同一条判定)。
        const qualifier = ghostQualifierDisplay(
          g,
          token !== g.manifest.command,
          ghostSourceLabels,
          ghostsForCommand,
        );
        return {
          kind: 'desktop',
          name: token,
          description: `${g.manifest.name} · ${t('settings.ghosts.commandPaletteTag')}${team}`,
          ...(qualifier
            ? { label: g.manifest.command, ...(qualifier.label ? { meta: qualifier.label } : {}) }
            : {}),
        } as UnifiedCommand;
      });
  }, [ghostSourceLabels, ghostsForCommand, isGhostSigil, t]);
  // 插件技能的安装/启用入口只进 / 面板,不进胶囊 roster 与发送期分派。
  const pluginSkillSetupEntries = pluginSkillSetup?.entries;
  const slashPaletteCommands = useMemo(
    () =>
      slashCommandsReady && pluginSkillSetupEntries
        ? addPluginSkillSetupCommands(composerSlashCommands, pluginSkillSetupEntries)
        : composerSlashCommands,
    [composerSlashCommands, pluginSkillSetupEntries, slashCommandsReady],
  );
  // 面板显示与键盘导航共用同一份命令源:$ 只列意识,/ 只列技能/命令。
  const paletteCommands = isGhostSigil ? ghostCommandItems : slashPaletteCommands;
  const slashPaletteBuddy = isGhostSigil ? undefined : buddy;
  const pluginSlashChoices = useMemo(() => trigger.kind === 'slash' && trigger.sigil === '/' && pluginCompletionItems
    ? pluginCompletionItems.map(item => ({ item, command: { kind: 'desktop' as const,
      name: `plugin-completion:${item.instanceId}:${item.providerId}:${item.id}`, label: item.label,
      description: item.description ?? '', meta: item.source } })) : [], [pluginCompletionItems, trigger.kind, isGhostSigil]);
  const pluginSlashCommands = useMemo(() => pluginSlashChoices.map(choice => choice.command), [pluginSlashChoices]);
  const filteredCommands = useMemo(
    () => (trigger.kind === 'slash' ? [
      ...filterSlashCommands(paletteCommands, trigger.query, undefined, slashPaletteBuddy),
      ...pluginSlashCommands,
    ] : []),
    [paletteCommands, trigger, pluginSlashCommands, slashPaletteBuddy],
  );

  // At-panel scan state
  const [atState, setAtState] = useState<AtPanelState>({ kind: 'loading' });
  const atScanSeqRef = useRef(0);
  const atLastScanQueryRef = useRef('');
  const atQueryScanTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      atScanSeqRef.current += 1;
      if (atQueryScanTimerRef.current !== null) {
        window.clearTimeout(atQueryScanTimerRef.current);
      }
    },
    [],
  );

  const runAtScan = useCallback(
    (query?: string, reservedSeq?: number) => {
      // SSH 远端会话不扫 @ 资源(无隧道)。统一面板仍可打开(动作 + 插件条目),
      // 资源区直接置空 ready,不能留 loading 骨架。
      if (isRemoteSession) {
        atScanSeqRef.current += 1;
        setAtState({ kind: 'ready', items: [], truncated: false });
        return;
      }
      // device-link 远程会话:带 deviceId 经隧道在被控端扫描(workingDir 是被控端路径);
      // 本机会话 deviceId 为 undefined → 本地扫描。
      // 远程**草稿**(NewMakerDraftRoute)此时 sessionId 还是 undefined、但 deviceLinkDeviceId prop 已设——
      // 必须优先用 prop,否则 @ 扫描落到控制端本机 FS(扫到同名目录的错文件),插进首条远程消息的 mention 不可用。
      const remoteDeviceId =
        deviceLinkDeviceId ?? (sessionId ? getSessionDeviceId(sessionId) : undefined);
      const normalizedQuery = query?.trim() ?? '';
      // device-link 纯远程草稿尚未选 workspace 时不能把空路径发给被控端扫描。
      // 空查询仅清空资源区；非空查询仍可经隧道搜索被控端任务历史。
      if (remoteDeviceId && !workingDir?.trim() && !normalizedQuery) {
        atScanSeqRef.current += 1;
        setAtState({ kind: 'ready', items: [], truncated: false });
        return;
      }
      const seq = reservedSeq ?? ++atScanSeqRef.current;
      if (atScanSeqRef.current !== seq) return;
      const preservePreviousItems = reservedSeq !== undefined && !!normalizedQuery;
      atLastScanQueryRef.current = normalizedQuery;
      setAtState((prev) => {
        if (prev.kind === 'ready' && normalizedQuery) {
          return { ...prev, searching: true };
        }
        return { kind: 'loading' };
      });
      scanAtResources(
        workingDir ?? '',
        paletteAgentKind,
        normalizedQuery ? 2000 : AT_MENTION_EMPTY_WORKSPACE_SCAN_CAP,
        normalizedQuery || undefined,
        remoteDeviceId,
        {
          sessionId,
          includeLocalContext: !remoteDeviceId,
          includeTaskHistory: !!normalizedQuery,
          unnamedLabel: t('ccAgent.common.unnamedSession'),
          onPartial: (partial) => {
            if (atScanSeqRef.current !== seq || !partial.success) return;
            setAtState((prev) => ({
              kind: 'ready',
              items:
                preservePreviousItems && prev.kind === 'ready'
                  ? mergeAtResourceItems(prev.items, partial.items)
                  : partial.items,
              truncated: partial.truncated || (prev.kind === 'ready' && prev.truncated),
              searching: true,
            }));
          },
        },
      )
        .then((res) => {
          if (atScanSeqRef.current !== seq) return;
          if (!res.success) {
            // 扫描失败不再整面板报错兜底插件:插件/动作条目独立于 atState,
            // 面板在有其它条目时把错误降级为底部一行 + 重试。
            setAtState({ kind: 'error', message: res.error ?? 'scan failed' });
            return;
          }
          setAtState({
            kind: 'ready',
            items: res.items,
            truncated: res.truncated,
          });
        })
        .catch((err: unknown) => {
          if (atScanSeqRef.current !== seq) return;
          const m = err instanceof Error ? err.message : String(err);
          setAtState({ kind: 'error', message: m });
        });
    },
    [workingDir, paletteAgentKind, isRemoteSession, sessionId, deviceLinkDeviceId, t],
  );

  const syntheticAtQuery = useMemo(
    () =>
      editor && syntheticAtAnchor !== null
        ? (() => {
            const rangeEnd = syntheticAtRangeEndRef.current;
            return rangeEnd == null
              ? null
              : deriveSyntheticAtQuery(editor, syntheticAtAnchor, rangeEnd);
          })()
        : null,
    [editor, syntheticAtAnchor, trigger],
  );
  useEffect(() => {
    if (syntheticAtAnchor === null || syntheticAtQuery !== null) return;
    setSyntheticAtAnchor(null);
  }, [setSyntheticAtAnchor, syntheticAtAnchor, syntheticAtQuery]);

  // synthetic 是一次显式激活：打开期间即使光标前仍能匹配 `/` / `@` typed run，
  // 也应继续由「+」锚点解释 query；否则刚打开就会被旧 trigger 抢回并立即收起。
  const effectiveAt = resolveComposerAtActivation({
    typed: trigger.kind === 'at' ? { from: trigger.from, query: trigger.query } : null,
    syntheticAnchor: syntheticAtAnchor,
    syntheticQuery: syntheticAtQuery,
  });
  // 合成「+」形态:查询词只认面板自己的搜索框(编辑器被面板盖住,那条路走不通);
  // 输入 @ 的形态仍以输入框里的文字为准。
  const atQuery =
    effectiveAt?.activation === 'synthetic' ? atPanelSearch : (effectiveAt?.query ?? '');

  const runNewGoalAction = useCallback(() => {
    const activeEditor = editorRef.current;
    const draftText =
      activeEditor && !activeEditor.isDestroyed
        ? serializeEditorContent(activeEditor).text.trim()
        : '';
    if (inSessionGoalEnabled) {
      setNewGoalInitial(draftText);
      setNewGoalOpen(true);
      return;
    }
    onNewGoal?.(draftText);
  }, [inSessionGoalEnabled, onNewGoal]);

  const composerSuggestionActions = useMemo<ComposerSuggestionAction[]>(() => {
    const actions: ComposerSuggestionAction[] = [];
    if (localAttachmentPickerEnabled) {
      actions.push({
        id: 'attach-files',
        label: t('extraDirs.addFiles'),
        disabled: composerMutationLocked,
        run: () => suggestionFileInputRef.current?.click(),
      });
      // 截图完成后添加回本输入框; 只在 macOS / Windows 主窗口提供 (见 composerScreenshot)。
      if (storageKey && canStartComposerScreenshot()) {
        actions.push({
          id: 'capture-screenshot',
          label: t('regionScreenshot.composerEntry'),
          disabled: composerMutationLocked,
          run: () => void startComposerScreenshot(storageKey),
        });
      }
    }
    if (inSessionGoalEnabled || onNewGoal) {
      actions.push({
        id: 'new-goal',
        label: t('goal.newGoalMenuItem'),
        disabled: composerMutationLocked,
        run: runNewGoalAction,
      });
    }
    if (planModeEntry) {
      actions.push({
        id: 'plan-mode',
        label: t('planMode.menuItem'),
        checked: planModeEntry.enabled,
        disabled: composerMutationLocked,
        run: () => planModeEntry.onToggle(!planModeEntry.enabled),
      });
    }
    if (collaboration) {
      const policyDisabled = collaboration.disabled === true;
      const retryable = policyDisabled && !!collaboration.onDisabledActivate;
      actions.push({
        id: 'collaboration',
        label: t('newChat.collaboration.modeLabel'),
        checked: collaboration.enabled,
        disabled: composerMutationLocked || (policyDisabled && !retryable),
        disabledReason: collaboration.disabledReason,
        run: () => {
          if (policyDisabled) {
            collaboration.onDisabledActivate?.();
            return;
          }
          if (collaboration.enabled) {
            collaboration.onChange({ enabled: false, worker: collaboration.worker });
            return;
          }
          if (collaboration.onOpenDetails) {
            collaboration.onOpenDetails();
            return;
          }
          collaboration.onChange({ enabled: true, worker: collaboration.worker });
        },
      });
    }
    // A new directory uses the existing Main-issued writable grant. The local
    // picker cannot authorize paths on an SSH or device-link execution host.
    if (
      onWritableDirsChange &&
      writableGrantScope &&
      !remoteHostId &&
      deviceLinkDeviceId === null
    ) {
      const currentExtraDirs = extraDirs ?? [];
      const currentWritableDirs = writableDirs ?? [];
      const totalDirs =
        countUserExtraDirs(currentExtraDirs) + countUserExtraDirs(currentWritableDirs);
      actions.push({
        id: 'add-extra-dir',
        label:
          totalDirs >= MAX_EXTRA_DIRS
            ? t('extraDirs.atLimit', { max: MAX_EXTRA_DIRS })
            : t('extraDirs.add'),
        disabled: settingsLocked || composerMutationLocked || totalDirs >= MAX_EXTRA_DIRS,
        // 先进「添加目录」二级页选最近目录，二级页底部再开系统选择器。
        opensPanelPage: true,
        run: () => openAddDirectoryViewRef.current(),
      });
    }
    if (onOpenProjectSettings) {
      actions.push({
        id: 'project-settings',
        label: t('projectSettings.title'),
        disabled: settingsLocked,
        run: onOpenProjectSettings,
      });
    }
    if (remoteComposerGhosts.failed) {
      actions.push({
        id: 'retry-plugins',
        label: t('extraDirs.retryRemotePlugins'),
        run: remoteComposerGhosts.reload,
      });
    }
    return actions;
  }, [
    collaboration,
    composerMutationLocked,
    extraDirs,
    inSessionGoalEnabled,
    localAttachmentPickerEnabled,
    onOpenProjectSettings,
    settingsLocked,
    onExtraDirsChange,
    onWritableDirsChange,
    onNewGoal,
    planModeEntry,
    remoteHostId,
    runNewGoalAction,
    remoteComposerGhosts.failed,
    remoteComposerGhosts.reload,
    storageKey,
    t,
    deviceLinkDeviceId,
    writableDirs,
    writableGrantScope,
  ]);
  const pluginAtActions = useMemo<ComposerSuggestionAction[]>(() => trigger.kind === 'at' && pluginCompletionItems
    ? pluginCompletionItems.map(item => ({ id: `plugin-completion:${item.instanceId}:${item.providerId}:${item.id}`,
      label: `${item.label} · ${item.source}`, searchText: trigger.query,
      canRun: () => canInsertPluginCompletion(trigger.from, trigger.query, pluginCompletionKey),
      run: () => { editor?.chain().focus().command(({ tr }) => {
        tr.insertText(item.insertText, trigger.from, tr.selection.from); return true;
      }).run(); },
    })) : [], [pluginCompletionItems, pluginCompletionKey, trigger.kind, editor]);

  const atResources = useMemo(
    () => {
      const scanned = atState.kind === 'ready' ? atState.items : [];
      const bots: AtResourceItem[] = botMentions.map((bot) => ({
        type: 'bot',
        name: bot.name,
        relPath: bot.id,
        ...(bot.description ? { description: bot.description } : {}),
        _nameLower: bot.name.toLowerCase(),
        _relPathLower: bot.id.toLowerCase(),
      }));
      return [...bots, ...scanned];
    },
    [atState, botMentions],
  );

  const filteredAt = useMemo(
    () =>
      effectiveAt
        ? buildComposerSuggestionEntries({
            query: atQuery,
            actions: pluginAtActions.length ? [...composerSuggestionActions, ...pluginAtActions] : composerSuggestionActions,
            resources: atResources,
            plugins: pluginSuggestions,
          })
        : [],
    [atQuery, atResources, composerSuggestionActions, effectiveAt, pluginSuggestions, pluginAtActions],
  );

  // When `@` panel opens, rescan so newly created files/agents show immediately.
  // biome-ignore lint/correctness/useExhaustiveDependencies: 首次打开只按 activation/from/context 扫一次；query 变化由下方 debounce effect 独立负责，避免每次按键立即重复扫描。
  useEffect(() => {
    if (!effectiveAt) return;
    runAtScan(atQuery);
  }, [effectiveAt?.activation, effectiveAt?.from, runAtScan, workingDir]);

  // Focused row index for each palette
  const [slashFocus, setSlashFocus] = useState(0);
  const [atFocus, setAtFocus] = useState(0);

  // Keep keyboard focus on an executable row when filtering or runtime status changes.
  useEffect(() => {
    setSlashFocus((current) =>
      current >= filteredCommands.length ||
      (filteredCommands[current] && isSlashCommandUnavailable(filteredCommands[current]))
        ? firstAvailableSlashCommandIndex(filteredCommands)
        : current,
    );
  }, [filteredCommands]);
  useEffect(() => {
    if (
      atFocus >= filteredAt.length ||
      (filteredAt[atFocus] && isComposerSuggestionEntryDisabled(filteredAt[atFocus]))
    ) {
      setAtFocus(firstEnabledSuggestionIndex(filteredAt));
    }
  }, [filteredAt, atFocus]);
  useEffect(() => {
    if (atQueryScanTimerRef.current !== null) {
      window.clearTimeout(atQueryScanTimerRef.current);
      atQueryScanTimerRef.current = null;
    }
    if (!effectiveAt) return;
    const normalizedQuery = atQuery.trim();
    if (normalizedQuery === atLastScanQueryRef.current) return;
    atLastScanQueryRef.current = normalizedQuery;
    const seq = ++atScanSeqRef.current;
    setAtState((prev) => (prev.kind === 'ready' ? { ...prev, searching: true } : prev));
    atQueryScanTimerRef.current = window.setTimeout(
      () => {
        atQueryScanTimerRef.current = null;
        runAtScan(normalizedQuery, seq);
      },
      normalizedQuery ? 200 : 0,
    );
    return () => {
      if (atQueryScanTimerRef.current !== null) {
        window.clearTimeout(atQueryScanTimerRef.current);
        atQueryScanTimerRef.current = null;
      }
    };
  }, [effectiveAt?.activation, effectiveAt?.from, workingDir, atQuery, runAtScan]);

  // ── Panel-close flags (Esc cancelation) ────────────────────────────
  // Once the user cancels a panel (Esc), we must NOT reopen it until the
  // user either (a) deletes the trigger char or (b) types a fresh one.
  // We track "suppressed trigger position" — if the active trigger's
  // anchor matches this, we treat the panel as closed.
  const [suppressedSlashAt, setSuppressedSlashAt] = useState<number | null>(null);
  const [suppressedAtAt, setSuppressedAtAt] = useState<number | null>(null);
  // Clear suppression when the trigger goes away naturally (caret moves
  // out of the run, chars typed past a whitespace, etc.)
  useEffect(() => {
    if (trigger.kind === 'none') {
      setSuppressedSlashAt(null);
      setSuppressedAtAt(null);
      return;
    }
    if (trigger.kind === 'slash' && suppressedSlashAt !== trigger.from) {
      setSuppressedSlashAt(null);
    }
    if (trigger.kind === 'at' && suppressedAtAt !== trigger.from) {
      setSuppressedAtAt(null);
    }
  }, [trigger, suppressedSlashAt, suppressedAtAt]);

  const slashOpen = trigger.kind === 'slash' && suppressedSlashAt !== trigger.from;
  const typedAtOpen =
    effectiveAt?.activation === 'typed' && !isRemoteSession && suppressedAtAt !== effectiveAt.from;
  const syntheticAtOpen = effectiveAt?.activation === 'synthetic';
  const atOpen = typedAtOpen || syntheticAtOpen;

  const closeAtPanel = useCallback(() => {
    if (effectiveAt?.activation === 'typed') {
      setSuppressedAtAt(effectiveAt.from);
    } else {
      setSyntheticAtAnchor(null);
    }
  }, [effectiveAt, setSyntheticAtAnchor]);

  useEffect(() => {
    if (!slashOpen) return;
    reloadSlashCommands({ forceReload: true });
  }, [slashOpen, reloadSlashCommands]);
  useEffect(() => {
    if (!slashOpen) {
      piRuntimeRetryRef.current = 0;
      return;
    }
    if (paletteAgentKind !== 'pi' || !sessionId) return;
    const waitingForRuntimeCommands = piRuntimeCommandStatus === 'pending';
    const waitingForProjectSkills = hasUnavailableProjectSkillPreview(mergedCommands);
    if (!waitingForRuntimeCommands && !waitingForProjectSkills) return;
    const attempt = piRuntimeRetryRef.current;
    if (attempt >= PI_RUNTIME_SKILL_RETRY_DELAYS_MS.length) return;
    piRuntimeRetryRef.current = attempt + 1;
    const timer = window.setTimeout(() => {
      reloadSlashCommands({ forceReload: true });
    }, PI_RUNTIME_SKILL_RETRY_DELAYS_MS[attempt]);
    return () => window.clearTimeout(timer);
  }, [
    mergedCommands,
    paletteAgentKind,
    piRuntimeCommandStatus,
    reloadSlashCommands,
    sessionId,
    slashOpen,
  ]);

  // ── Panel → editor bridge for keyboard nav ─────────────────────────
  // The editor's `handleKeyDown` fires before React re-renders, so we need
  // a ref that always points at the freshest panel handler.
  const panelBridgeRef = useRef<{
    captureKey: (e: KeyboardEvent) => boolean;
  } | null>(null);

  useEffect(() => {
    panelBridgeRef.current = {
      captureKey: (e) => {
        if (!slashOpen && !atOpen) return false;
        switch (resolveComposerSuggestionKey(e)) {
          case 'ArrowDown':
            if (slashOpen && filteredCommands.length > 0) {
              setSlashFocus((i) => nextAvailableSlashCommandIndex(filteredCommands, i, 1));
              return true;
            }
            if (atOpen && filteredAt.length > 0) {
              setAtFocus((i) => nextEnabledSuggestionIndex(filteredAt, i, 1));
              return true;
            }
            return false;
          case 'ArrowUp':
            if (slashOpen && filteredCommands.length > 0) {
              setSlashFocus((i) => nextAvailableSlashCommandIndex(filteredCommands, i, -1));
              return true;
            }
            if (atOpen && filteredAt.length > 0) {
              setAtFocus((i) => nextEnabledSuggestionIndex(filteredAt, i, -1));
              return true;
            }
            return false;
          case 'Enter':
          case 'Tab':
            if (slashOpen) {
              const focusedCommand = filteredCommands[slashFocus];
              if (!focusedCommand) {
                if (trigger.kind === 'slash') setSuppressedSlashAt(trigger.from);
                return true;
              }
              if (isSlashCommandUnavailable(focusedCommand)) {
                setSlashFocus(firstAvailableSlashCommandIndex(filteredCommands));
                if (!hasAvailableSlashCommand(filteredCommands) && trigger.kind === 'slash') {
                  setSuppressedSlashAt(trigger.from);
                }
                return true;
              }
              insertSlashCommand(focusedCommand);
              return true;
            }
            if (
              atOpen &&
              filteredAt[atFocus] &&
              !isComposerSuggestionEntryDisabled(filteredAt[atFocus])
            ) {
              void handleComposerSuggestionSelect(filteredAt[atFocus]);
              return true;
            }
            return false;
          case 'Escape':
            if (slashOpen && trigger.kind === 'slash') {
              setSuppressedSlashAt(trigger.from);
              return true;
            }
            if (atOpen) {
              closeAtPanel();
              return true;
            }
            return false;
          case 'Backspace':
            // 判据用编辑器自己的查询词,不用 atQuery:atQuery 现在可能是面板搜索框的词,
            // 用它会让「按退格收面板」失效,退格转而删掉被面板盖住的正文(看不见的删除)。
            if (syntheticAtOpen && !syntheticAtQuery) {
              closeAtPanel();
              return true;
            }
            return false;
          case 'ArrowLeft':
            return false;
          default:
            return false;
        }
      },
    };
  });

  // ── Palette insertions ─────────────────────────────────────────────
  const insertSlashCommand = useCallback(
    (cmd: UnifiedCommand) => {
      if (
        !editor ||
        editor.isDestroyed ||
        trigger.kind !== 'slash' ||
        composerMutationLockedRef.current ||
        editor.view.composing ||
        isSlashCommandUnavailable(cmd)
      ) {
        return;
      }
      const { from } = trigger;
      if (cmd.name.startsWith('plugin-completion:')) {
        const choice = pluginSlashChoices.find(choice => choice.command === cmd);
        if (!choice || !canInsertPluginCompletion(from, trigger.query, pluginCompletionKey)) return;
        editor.chain().focus().command(({ tr }) => {
          tr.insertText(choice.item.insertText, from, editor.state.selection.from); return true;
        }).run();
        setSuppressedSlashAt(from);
        return;
      }
      // Preserve any draft after the caret. Only consume a suffix when it
      // completes this exact command (e.g. `/compa|ct`) at a real boundary.
      const replacementNames = commandPaletteReplacementNames(cmd);
      const buddyLabel = buddySkillLabel(cmd, slashPaletteBuddy);
      if (buddyLabel) replacementNames.push(buddyLabel);
      const runEnd = resolveSlashCommandRunEnd(
        editor.state.doc,
        from,
        trigger.query,
        replacementNames,
      );
      const setupSkillName = pluginSkillSetupName(cmd);
      if (setupSkillName) {
        if (trigger.sigil !== '/' || !pluginSkillSetup) return;
        // 安装/启用入口:删掉已键入的 `/query`、先落草稿再交给父组件走安装引导,
        // 装好后由父组件把 `/技能 ` 填回这个输入框。
        editor.chain().command(({ tr }) => {
          tr.delete(from, runEnd);
          return true;
        }).run();
        draftSaveSchedulerRef.current?.flush();
        pluginSkillSetup.onSelect(setupSkillName);
        return;
      }
      let planModeCommandConsumed = false;
      const applied = editor
        .chain()
        .focus()
        .command(({ tr }) => {
          planModeCommandConsumed = consumePlanModeComposerCommand(
            tr,
            from,
            runEnd,
            cmd,
            planModeCommandAvailable && trigger.sigil === '/',
          );
          if (planModeCommandConsumed) return true;
          if (trigger.sigil === '$') {
            // 意识指令:纯文本 `$命令 `(不建 chip)——发送期由 expandGhostCommand
            // 识别并追加机器指令,序列化零特判。
            tr.replaceWith(from, runEnd, editor.schema.text(`$${cmd.name} `));
          } else {
            // 展示层写入人类名(`/git`);Pi 线路名(`/skill:git`)只在发送期改写。
            replaceSlashCommandRunWithText(tr, editor.schema, from, runEnd, cmd.name);
            if (window.electronAPI.hostClientMode && from === 1 && isWindowSlashCommand(cmd.name))
              selectWindowSlashCommand(tr, cmd);
          }
          return true;
        })
        .run();
      if (applied && planModeCommandConsumed) {
        planModeEntry?.onToggle(!planModeEntry.enabled);
      }
    },
    [editor, planModeCommandAvailable, planModeEntry, pluginSkillSetup, trigger, pluginSlashChoices, pluginCompletionKey, slashPaletteBuddy],
  );

  const resolveEffectiveAtRange = useCallback((names: string[]): { from: number; to: number } | null => {
    if (!editor || !effectiveAt) return null;
    const { from } = effectiveAt;

    // synthetic query 没有文档内触发符，替换范围由 transaction mapping 单独跟踪。
    if (effectiveAt.activation === 'synthetic') {
      const to = syntheticAtRangeEndRef.current;
      return to !== null && to >= from ? { from, to } : null;
    }

    return resolveAtResourceCompletionRange(
      editor.state.doc,
      editor.state.selection,
      from,
      effectiveAt.query,
      names,
    );
  }, [editor, effectiveAt]);

  const insertAtResource = useCallback(
    (selectedItem: AtResourceItem) => {
      if (!editor || !effectiveAt) return;
      const directoryQuery = getAtDirectoryCompletionQuery(selectedItem);
      const { name, relPath, type } = selectedItem;
      const range = resolveEffectiveAtRange([
        name, name.replace(/\.md$/, ''), relPath,
        ...(directoryQuery ? [directoryQuery, `${name}/`] : []),
        ...(type === 'agent' ? [relPath.split('/').pop() ?? ''] : []),
      ]);
      if (!range) return;
      const { from, to } = range;
      // `file-picker` remains in the shared AtResourceItem protocol for
      // compatibility, but the unified composer no longer assembles that
      // duplicate row. Keep a defensive guard for exhaustive type narrowing.
      if (selectedItem.type === 'file-picker') return;
      if (selectedItem.type === 'plugin-command') {
        if (!selectedItem.pluginId) return;
        const ghost = findInstalledGhostByInstanceId(
          composerGhostsRef.current,
          selectedItem.pluginId,
        );
        if (!ghost?.enabled) return;

        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            tr.delete(from, to);
            return true;
          })
          .run();

        if (ghost.manifest.command) {
          placeGhostAtComposerStart(editor, ghost, composerGhostsRef.current);
        }

        closeAtPanel();
        return;
      }
      if (directoryQuery) {
        // 合成「+」形态:查询词在面板搜索框里 —— 钻取改搜索框就行,不往编辑器正文塞
        // 路径文本(那会在选完文件后残留一段没人要的字);也不要把焦点从搜索框抢走,
        // 抢走会让 MorphPopover 认定焦点出了本层,直接把面板关掉。
        if (effectiveAt.activation === 'synthetic') {
          setAtPanelSearch(directoryQuery);
          setAtFocus(0);
          return;
        }
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            const replacement = getDirectoryDrilldownReplacement(tr.doc, to, directoryQuery);
            tr.replaceWith(from, replacement.to, editor.schema.text(replacement.text));
            if (replacement.selectionOffset !== null) {
              tr.setSelection(TextSelection.create(tr.doc, from + replacement.selectionOffset));
            }
            return true;
          })
          .run();
        setAtFocus(0);
        return;
      }
      const attrs: MentionChipAttrs = {
        kind: selectedItem.type,
        label: selectedItem.name.replace(/\.md$/, ''),
        // For agent chips we stash the bare name so serialization can
        // degrade to `@{name}` if the host can't map it; for files/dirs
        // we stash the relative path as-is.
        path: selectedItem.type === 'agent' ? selectedItem.name : selectedItem.relPath,
        ...(selectedItem.type === 'plugin-resource' && selectedItem.sourceLabel
          ? { sourceLabel: selectedItem.sourceLabel }
          : {}),
        ...(selectedItem.type === 'plugin-resource' && selectedItem.description
          ? { sourceDescription: selectedItem.description }
          : {}),
      };
      // For agent: store final canonical path in `path` if we know it maps
      // to an existing file. Here we DO know (we just scanned), so use the
      // canonical form.
      if (selectedItem.type === 'agent') {
        attrs.path = selectedItem.relPath; // .claude/agents/<name>.md
      } else if (selectedItem.type === 'session') {
        attrs.label = sanitizeSessionChipTitle(selectedItem.name);
        attrs.titled = true;
      }
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          const node = editor.schema.nodes.mentionChip.create(attrs);
          // Keep punctuation adjacent to the chip; otherwise leave the usual
          // separator so the next typed word does not join the resource. A
          // directory drill-down may already have left that separator in the
          // preserved draft immediately after the caret.
          const appendSeparator = mentionNeedsTrailingSeparator(tr.doc, to);
          tr.replaceWith(
            from,
            to,
            appendSeparator ? [node, editor.schema.text(' ')] : [node],
          );
          return true;
        })
        .run();
      closeAtPanel();
    },
    [closeAtPanel, editor, effectiveAt, resolveEffectiveAtRange, setSyntheticAtAnchor],
  );

  const handleComposerSuggestionSelect = useCallback(
    (entry: ComposerSuggestionEntry) => {
      if (isComposerSuggestionEntryDisabled(entry)) return;
      if (entry.kind === 'action' && entry.action.canRun && !entry.action.canRun()) return;
      if (entry.kind === 'resource') {
        void insertAtResource(entry.item);
        return;
      }
      if (!editor) return;
      if (entry.action.id.startsWith('plugin-completion:')) {
        entry.action.run();
        closeAtPanel();
        return;
      }
      const range = resolveEffectiveAtRange([entry.action.label]);
      if (!range) return;
      // 打开面板下一级页面的动作不把焦点还给编辑器：TipTap 的 focus 延后执行，焦点落回
      // 编辑器时「+」弹层按焦点离开收起，刚打开的下一级页面会随之关掉。
      const chain = entry.action.opensPanelPage ? editor.chain() : editor.chain().focus();
      chain
        .command(({ tr }) => {
          tr.delete(range.from, range.to);
          return true;
        })
        .run();
      closeAtPanel();
      entry.action.run();
    },
    [closeAtPanel, editor, insertAtResource, resolveEffectiveAtRange],
  );

  // 合成「+」面板的统一关闭:收面板 + 按焦点位置决定是否把焦点交还编辑器。
  // 面板内收起(搜索框空框退格 / Esc)时焦点还在面板里:立刻接管回编辑器,否则
  // MorphPopover 的收合快照会判定「键盘关闭」,动画结束把焦点还给「+」按钮,
  // 用户接着打的字被按钮吃掉。焦点已被用户挪到面板外(Tab 出去 / 点了其他
  // 控件)则不抢,否则就是偷走用户刚聚焦的控件。搜索框退格走的 onClose 不经过
  // MorphPopover 的 onOpenChange,所以面板的 onClose 也必须接到这里。
  const closeComposerSuggestionPanel = useCallback(() => {
    setSyntheticAtAnchor(null);
    const active = document.activeElement;
    if (active instanceof Element && active.closest('[data-composer-suggestion-panel]')) {
      editorRef.current?.commands.focus();
    }
  }, [setSyntheticAtAnchor]);

  const handleComposerSuggestionOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        closeComposerSuggestionPanel();
        return;
      }
      if (!editor || editor.isDestroyed || composerMutationLocked) return;
      if (trigger.kind === 'slash') {
        setSuppressedSlashAt(trigger.from);
      } else if (trigger.kind === 'at') {
        setSuppressedAtAt(trigger.from);
      }
      setSyntheticAtAnchor(editor.state.selection.from);
      setAtFocus(0);
      // 不在这里抢编辑器焦点:面板的搜索框自己会拿焦点(面板浮在编辑器上方,
      // 焦点留在编辑器等于让人对着看不见的输入框打字)。
    },
    [closeComposerSuggestionPanel, composerMutationLocked, editor, trigger],
  );
  const composerSuggestionFocusTarget = useCallback(() => {
    if (!editor || editor.isDestroyed || composerMutationLockedRef.current) return null;
    return editor.view.dom;
  }, [editor]);

  useEffect(() => {
    if (!syntheticAtOpen) setAddDirViewOpen(false);
  }, [syntheticAtOpen]);
  // 「添加目录…」从 @ 或「+」触发都落到「+」面板的二级页：选中动作已收起原面板，这里在同一轮重新打开。
  openAddDirectoryViewRef.current = () => {
    handleComposerSuggestionOpenChange(true);
    setAddDirViewOpen(true);
  };
  const handleAddRecentDir = useCallback(
    async (option: FolderPickerOption) => {
      if (!onWritableDirsChange || !writableGrantScope) return;
      await addRecentWritableDir({
        path: option.path,
        writableDirs: writableDirs ?? [],
        otherDirs: extraDirs ?? [],
        writableGrantScope,
        onChange: onWritableDirsChange,
      });
      closeComposerSuggestionPanel();
    },
    [closeComposerSuggestionPanel, extraDirs, onWritableDirsChange, writableDirs, writableGrantScope],
  );
  const handleBrowseExtraDir = useCallback(async () => {
    if (!onWritableDirsChange || !writableGrantScope) return;
    const added = await pickAndAddExtraDir({
      extraDirs: writableDirs ?? [],
      otherDirs: extraDirs ?? [],
      workingDir,
      writableGrantScope,
      onChange: onWritableDirsChange,
      confirm: confirmDialog,
      parentDirectoryConfirm: {
        title: t('extraDirs.writableParentConfirmTitle'),
        description: (path) => t('extraDirs.writableParentConfirmDescription', { path }),
        confirmText: t('extraDirs.parentConfirmAccept'),
        cancelText: t('extraDirs.parentConfirmCancel'),
      },
    });
    // 取消或未加入时留在二级页，用户可以改选最近目录。
    if (added) closeComposerSuggestionPanel();
  }, [
    closeComposerSuggestionPanel,
    confirmDialog,
    extraDirs,
    onWritableDirsChange,
    t,
    workingDir,
    writableDirs,
    writableGrantScope,
  ]);

  // ── Send / Stop wiring ─────────────────────────────────────────────
  const dispatchSendInFlightKeysRef = useRef(new Set<string>());
  const dispatchSendClearedKeysRef = useRef(new Set<string>());
  const dispatchSendRef = useRef<(deliveryMode?: MessageDeliveryMode) => void | Promise<void>>(
    () => {},
  );
  const dispatchSend = useCallback(
    async (deliveryMode: MessageDeliveryMode = 'queue') => {
      if (!editor) return;
      if (disabled || sendBlocked || sessionModelLoading) return;
      if ((folderTransfers.hasPending || waitingForFoldersRef.current) &&
          (!(await waitForFolders()) || editor.isDestroyed)) return;
      // React 的 disabled 状态可能尚未完成下一帧渲染；同步读协调器兜住点击、快捷键、
      // 语音发送等所有入口，确保 host 已登记切换意图后才允许 maker:send。
      if (sessionId && hasPendingAgentSendDispatch(sessionId)) return;
      const sourceSessionId = sessionId;
      const selectedSlashCommand = window.electronAPI.hostClientMode
        ? selectedWindowSlashCommand(editor.state) : undefined;
      const sourceRemoteGhosts = deviceLinkDeviceId ? composerGhostsRef.current : null;
      const sourceStorageKey = storageKey;
      const sourceWorkingDir = workingDirRef.current;
      const sendInFlightKey = sourceStorageKey ?? sourceSessionId ?? '__draft__';
      if (dispatchSendInFlightKeysRef.current.has(sendInFlightKey)) return;
      const optimisticallyClearRemoteComposer = Boolean(deviceLinkDeviceId && sourceSessionId);
      // Device-link sends freeze the entire composer at click time. Any remote
      // reference hydration happens against this immutable payload after the
      // live composer is cleared, so the user can immediately type the next
      // message without it leaking into or being cleared by this send.
      // Local/SSH still serialize after live reference hydration, but they
      // keep the same click-time restore snapshot so a rejected send can put
      // the original draft back without waiting for enqueue to settle.
      const editorOwnsSourceAtStart = editorOwnsSourceDraft({
        editorDestroyed: editor.isDestroyed,
        editorStorageKey: storageKeyForDraftRef.current,
        sourceStorageKey,
      });
      // Delayed voice stop-and-send can fire after the reused editor already
      // shows the next task. Never snapshot that live document as the source
      // restore payload; use the frozen extras or the source draft slot.
      const serializedAtClick =
        optimisticallyClearRemoteComposer && editorOwnsSourceAtStart
          ? serializeEditorContent(editor)
          : null;
      const sourceDraftAtStart =
        !editorOwnsSourceAtStart && sourceStorageKey
          ? getComposerDraft(sourceStorageKey)
          : undefined;
      const frozenSourceAtStart =
        !editorOwnsSourceAtStart &&
        frozenVoiceSendRef.current?.sourceStorageKey === sourceStorageKey
          ? frozenVoiceSendRef.current
          : null;
      let documentBeforeOptimisticClear = editorOwnsSourceAtStart
        ? editor.getJSON()
        : (sourceDraftAtStart?.text ?? { type: 'doc', content: [{ type: 'paragraph' }] });
      let attachmentsBeforeOptimisticClear = editorOwnsSourceAtStart
        ? [...latestAttachmentsRef.current]
        : [...(frozenSourceAtStart?.attachments ?? sourceDraftAtStart?.attachments ?? [])];
      let commentsBeforeOptimisticClear = editorOwnsSourceAtStart
        ? [...browserCommentsRef.current]
        : [...(frozenSourceAtStart?.comments ?? sourceDraftAtStart?.browserComments ?? [])];
      const dataOwnerAtOptimisticClear = getDataOwnerGeneration();
      const finishAgentSendDispatch = sourceSessionId
        ? tryBeginAgentSendDispatch(sourceSessionId)
        : () => {};
      if (!finishAgentSendDispatch) return;
      draftSaveSchedulerRef.current?.flush();
      const builtInSkillIntent = sourceStorageKey ? getComposerDraft(sourceStorageKey)?.builtInSkillIntent : undefined;
      dispatchSendInFlightKeysRef.current.add(sendInFlightKey);
      // 发送新消息时立即递增 turnGen，并在任何 await / clearContent 前消费来源 session
      // 的推荐：旧 Promise 不能落地，正文程序化清空时也不会闪回上一轮推荐。
      turnGenRef.current += 1;
      showRecommendationRef.current = false;
      if (sourceSessionId) dismissPromptRecommendation(sourceSessionId);
      // Local/SSH lock the live composer only while the click-time document
      // is still on screen (reference hydration / preflight). After the
      // optimistic clear, the editor must stay editable for the next message.
      // A background source send after a session switch must not lock the
      // newly restored composer.
      const lockCurrentComposer =
        !optimisticallyClearRemoteComposer && storageKeyForDraftRef.current === sourceStorageKey;
      if (lockCurrentComposer) {
        captureSendFocusForRestore();
        setSendDispatchInFlight(true);
      }
      try {
        let serializedContent = serializedAtClick;
        let frozenVoiceSend = frozenVoiceSendRef.current;
        if (!serializedContent) {
          if (sourceSessionId && hasPendingAgentSwitchOperation(sourceSessionId)) return;
          const editorOwnsSource = editorOwnsSourceDraft({
            editorDestroyed: editor.isDestroyed,
            editorStorageKey: storageKeyForDraftRef.current,
            sourceStorageKey,
          });
          if (editorOwnsSource) {
            await resolveSessionMessageReferencesForSend(editor);
            if (sourceSessionId && hasPendingAgentSwitchOperation(sourceSessionId)) return;
            if (
              editorOwnsSourceDraft({
                editorDestroyed: editor.isDestroyed,
                editorStorageKey: storageKeyForDraftRef.current,
                sourceStorageKey,
              })
            ) {
              serializedContent = serializeEditorContent(editor);
              if (frozenVoiceSendRef.current?.sourceStorageKey === sourceStorageKey) {
                frozenVoiceSendRef.current = null;
              }
            }
          }
          // Switch during hydration may have just frozen the source send.
          frozenVoiceSend = frozenVoiceSendRef.current;
          if (!serializedContent) {
            if (
              !frozenVoiceSend ||
              frozenVoiceSend.kind !== 'send' ||
              frozenVoiceSend.sourceStorageKey !== sourceStorageKey
            ) {
              return;
            }
            const submitted = voiceInput.getLastSubmittedText();
            const refined = voiceInput.getLastRefinement()?.refinedText ?? '';
            serializedContent = {
              ...frozenVoiceSend.serialized,
              text: applyVoiceResultToSerializedText(
                frozenVoiceSend.serialized.text,
                submitted,
                refined,
              ),
            };
            documentBeforeOptimisticClear = plainTextToComposerDocument(serializedContent.text);
            attachmentsBeforeOptimisticClear = [...frozenVoiceSend.attachments];
            commentsBeforeOptimisticClear = [...frozenVoiceSend.comments];
            frozenVoiceSendRef.current = null;
          }
        }
        const {
          text: editorText,
          mentions,
          hasQuotes,
          agentReferences: serializedAgentReferences,
          pastedTextRanges: originalPastedTextRanges,
          slashCommandRanges: originalSlashCommandRanges,
        } = serializedContent;
        let agentReferences = serializedAgentReferences;
        let pastedTextRanges = originalPastedTextRanges;
        let slashCommandRanges = originalSlashCommandRanges;
        const sourceDraftExtras =
          sourceStorageKey !== undefined ? getComposerDraft(sourceStorageKey) : undefined;
        const frozenExtras =
          frozenVoiceSend?.sourceStorageKey === sourceStorageKey ? frozenVoiceSend : null;
        const sourceOwnedExtras = resolveSourceOwnedComposerExtras({
          editorOwnsSource: editorOwnsSourceDraft({
            editorDestroyed: editor.isDestroyed,
            editorStorageKey: storageKeyForDraftRef.current,
            sourceStorageKey,
          }),
          liveAttachments: latestAttachmentsRef.current,
          liveComments: browserCommentsRef.current,
          sourceAttachments: frozenExtras?.attachments ?? sourceDraftExtras?.attachments,
          sourceComments: frozenExtras?.comments ?? sourceDraftExtras?.browserComments,
        });
        const attachmentsForSend = optimisticallyClearRemoteComposer
          ? attachmentsBeforeOptimisticClear
          : sourceOwnedExtras.attachments;
        const commentsForSend = optimisticallyClearRemoteComposer
          ? commentsBeforeOptimisticClear
          : sourceOwnedExtras.comments;
        if (
          CINDY_MAKE_ENABLED &&
          classifyCindyMakeCommand(editorText, slashCommandsReady ? mergedCommands : null).kind !== 'none'
        ) {
          const isMakeSourceCurrent = () =>
            isDataOwnerGenerationCurrent(dataOwnerAtOptimisticClear) &&
            editorOwnsSourceDraft({
              editorDestroyed: editor.isDestroyed,
              editorStorageKey: storageKeyForDraftRef.current,
              sourceStorageKey,
            });
          const makeResult = await tryStartCindyMakeCommand({
            text: editorText,
            commands: slashCommandsReady ? mergedCommands : null,
            sessionId: sourceSessionId,
            remoteHostId,
            deviceId: deviceLinkDeviceId,
            agentKind: currentModelAgentKind,
            workingDir: workingDirRef.current,
            hasUnsupportedContent:
              attachmentsForSend.length > 0 || commentsForSend.length > 0 ||
              hasQuotes || mentions.length > 0 || agentReferences.length > 0,
            isCurrent: isMakeSourceCurrent,
            createOptions: {
              // Home needs only a chat container; a project task could bootstrap Git.
              workspaceKind: 'dialogue',
              agentKind: currentModelAgentKind === 'claude-code' ? 'cc' : currentModelAgentKind ?? undefined,
              model: activeModel,
              effort: selectedEffort,
              permissionMode: activePermissionMode,
              providerId: activeProviderId || null,
              fastMode,
              planModeEnabled: planModeEntry?.enabled ?? false,
            },
          });
          if (!isMakeSourceCurrent() || makeResult.kind === 'stale') return;
          if (makeResult.kind === 'blocked') {
            toast.warning(t(makeResult.messageKey));
            return;
          }
          if (makeResult.kind === 'failed') {
            toast.error(t('cindyMakeDoctor.failed'));
            return;
          }
          if (makeResult.kind === 'started' || makeResult.kind === 'preflight') {
            // 程序性清空不刷新打字信号（isRestoringRef 守卫），与其它 clearContent 口径一致。
            isRestoringRef.current = true;
            try {
              editor.commands.clearContent(true);
            } finally {
              isRestoringRef.current = false;
            }
            historyIndexRef.current = -1;
            hydratedHistoryDocumentRef.current = null;
            draftRef.current = null;
            if (sourceStorageKey) clearComposerDraft(sourceStorageKey);
            if (makeResult.kind === 'preflight') {
              const {
                agentKind,
                model,
                effort,
                permissionMode,
                providerId,
                fastMode,
                planModeEnabled,
              } = makeResult.createOptions ?? {};
              setMakePreflight({
                request: makeResult.request,
                sessionId: sourceSessionId,
                createOptions: {
                  agentKind,
                  model,
                  effort,
                  permissionMode,
                  providerId,
                  fastMode,
                  planModeEnabled,
                },
              });
            } else if (makeResult.sessionId !== sourceSessionId) {
              navigate('/cc-agent/' + makeResult.sessionId);
            }
            return;
          }
        }
        if (
          isPlanModeComposerCommandText(
            editorText,
            planModeEntry !== undefined,
            slashCommandsReady ? mergedCommands : null,
          )
        ) {
          const editorOwnsSource = editorOwnsSourceDraft({
            editorDestroyed: editor.isDestroyed,
            editorStorageKey: storageKeyForDraftRef.current,
            sourceStorageKey,
          });
          const existingDraft = sourceStorageKey ? getComposerDraft(sourceStorageKey) : undefined;
          // Capture this before consuming `/plan`, which clears the live editor.
          const draftText = planModeComposerDraftText(
            editorOwnsSource,
            editorOwnsSource ? editor.getJSON() : null,
            existingDraft?.text,
            true,
          );
          if (editorOwnsSource) {
            planModeEntry?.onToggle(!planModeEntry.enabled);
            isRestoringRef.current = true;
            try {
              editor.commands.clearContent(true);
            } finally {
              isRestoringRef.current = false;
            }
            historyIndexRef.current = -1;
            hydratedHistoryDocumentRef.current = null;
            draftRef.current = null;
          }
          if (sourceStorageKey) {
            if (
              existingDraft?.permissionModeOverride !== undefined ||
              shouldPreservePlanModeComposerDraft(attachmentsForSend.length, commentsForSend.length)
            ) {
              saveComposerDraft(
                sourceStorageKey,
                {
                  text: draftText,
                  attachments: attachmentsForSend,
                  quotes: existingDraft?.quotes ?? [],
                  browserComments: commentsForSend,
                },
                { silent: true },
              );
            } else {
              clearComposerDraft(sourceStorageKey);
            }
          }
          return;
        }
        // composerQuote 在其正文位置序列化成 markdown blockquote,支持引用与回复交错。
        // browser-comment-chip:页面评论序列化为 `# Browser comments:` 段拼在正文后
        // (截图在下方并入 filesToSend,与文本块里的 "attached as a labeled image"
        // caption 对应)。
        const text = formatBrowserCommentsForSend(commentsForSend, editorText);
        if (!text && attachmentsForSend.length === 0) return;

        // device-link 模型清单未结算或真实读取失败时禁止发送。模型选择器会同步显示
        // loading / error；这里兜住快捷键、语音等间接派发入口，避免旧快照继续路由。
        if (remoteModelListBlocked) {
          if (remoteModelListStatus === 'error' || (sshCodexHostId && sshCodexProviders.status === 'error')) {
            toast.error(t('newChat.modelSelector.remoteLoadFailed'));
          } else {
            toast.warning(t('newChat.modelSelector.remoteLoading'));
          }
          return;
        }

        // 预检:会话显式选中的来源已断开 → 发送前拦截。main 侧懒创建会从 DB 水合 providerId
        // 直接 LAZY_CREATE_FAILED(renderer 的 sendProviderId=null 救不了已建会话),所以这里
        // 弹窗给出明确原因 + 去设置入口,而不是让请求出去撞一个原始错误码。
        // Send 按钮已被 selectedSourceDisconnected 禁用,此 guard 兜底覆盖间接派发路径。
        const managedSourceRecovery = canRecoverManagedSource && deliveryMode !== 'steer';
        if (selectedSourceDisconnected && !canAttemptBaselineRecovery && !managedSourceRecovery) {
          const goConnect = await confirmDialog({
            title: t('newChat.sourceDisconnected.title'),
            description: t('newChat.sourceDisconnected.description'),
            confirmText: t('newChat.sourceDisconnected.connect'),
            cancelText: t('logic.confirm.cancel'),
            autoFocusConfirm: true,
          });
          if (goConnect) navigate('/settings?tab=providers');
          return;
        }

        if (sshCodexSourceUnsupported && enforceConnectedSourceGate && !canAttemptBaselineRecovery) {
          toast.error(t('settings.remote.startSession.unsupportedCodexSource'));
          return;
        }

        // 预检(通用、provider-aware): 当前模型在当前 agent 下「一个已连接来源都没有」
        // 时,不把请求扔给 SDK 等 401,改弹确认框引导用户去「设置 → 模型供应商」连接。
        // 取代过去仅 cc + 仅 api_key 的写法 —— 现在 OAuth / XD 网关 / 未来自定义供应商
        // 都按 ProviderView.connected 统一计入(chatEligibleSourcesForModel onlyConnected),
        // 未来加新供应商无需改这里。判定数据来自本地 IPC(useProviders),无网络往返、
        // ~ms 级。只有「确实零已连接来源」才拦截;≥1 个直接放行(无弹窗)。
        // currentModelAgentKind 解析不出(罕见:capabilities 未就绪)时不拦,交给下游
        // 处理,不误伤。用 chatEligibleSourcesForModel 而非裸 sourcesForModel:
        // 非聊天来源不该被当成"可以发"放行(issue #882 第 3 点,2026-07 review)。
        if (
          enforceConnectedSourceGate && !canAttemptBaselineRecovery &&
          currentModelAgentKind && !sendRoutesOwnModel && !managedSourceRecovery &&
          // 旧被控端明确不支持 provider:list 时，控制端没有可检查的来源镜像；
          // 与模型列表一致交给 capabilities + 被控端发送链路做兼容回退。
          !(deviceLinkDeviceId && remoteProviders.unsupported)
        ) {
          // 已建会话按实际路由口径判(includeDisabled,与上方 hasConnectedSendSource
          // 同则):运行中会话不因停用打断,最终 preflight 若按准入 rail 判会在全停时
          // 弹「去连接来源」把继续发送挡死(PR #744 review 第十八轮)。草稿保持准入口径。
          const connectedSources = chatEligibleSourcesForModel(
            providers,
            activeModel,
            currentModelAgentKind,
            {
              onlyConnected: true,
              includeDisabled: !!sessionId,
            },
          );
          if (connectedSources.length === 0) {
            const goConnect = await confirmDialog({
              title: t('newChat.noProvider.title'),
              description: t('newChat.noProvider.description'),
              confirmText: t('newChat.noProvider.connect'),
              cancelText: t('logic.confirm.cancel'),
              autoFocusConfirm: true,
            });
            if (goConnect) navigate('/settings?tab=providers');
            return;
          }
        }

        // 评论截图并入发送附件(item.screenshot 即 AttachedFile,顺序在用户附件后,
        // 与评论块的编号 caption 对应)。
        const commentScreenshots = commentsForSend.map((c) => c.screenshot);
        const filesToSend =
          attachmentsForSend.length > 0 || commentScreenshots.length > 0
            ? [...attachmentsForSend, ...commentScreenshots]
            : undefined;
        const mentionsToSend = mentions.length > 0 ? mentions : undefined;
        // 意识 $指令展开(C3d 双触发):`$画图 ...` 开头且命中已唤醒意识时,
        // 追加"必须走 cindy 总机"的机器指令;未命中原样发送。
        // 远控沿用发送开始时的目标设备快照；本机仍读取最新窗口清单并检查目录禁用。
        const eligibleGhosts: GhostCommandSource[] = sourceRemoteGhosts ?? filterGhostsForWorkdir(
          installedGhostsRef.current,
          workingDirRef.current,
        );
        const ghostCommandToken = parseGhostCommandToken(text);
        const usedGhost = ghostCommandToken
          ? findGhostByCommand(eligibleGhosts, ghostCommandToken.word, ghostCommandToken.namespace)
          : null;
        let routedText = expandGhostCommand(text, eligibleGhosts);
        const sendSnapshot = captureComposerSendSnapshot(
          editor.getJSON(),
          latestAttachmentsRef.current,
          browserCommentsRef.current,
        );
        if (
          !optimisticallyClearRemoteComposer &&
          editorOwnsSourceDraft({
            editorDestroyed: editor.isDestroyed,
            editorStorageKey: storageKeyForDraftRef.current,
            sourceStorageKey,
          })
        ) {
          // Local/SSH hydrate mentions on the live editor first. Refresh the
          // restore snapshot to that post-hydration document so a rejected
          // send puts back exactly what enqueue would have taken. After a
          // session switch the reused editor already holds the next task;
          // keep the click-time / frozen source extras so failure restore
          // cannot write the target draft into the source slot.
          documentBeforeOptimisticClear = editor.getJSON();
          attachmentsBeforeOptimisticClear = [...latestAttachmentsRef.current];
          commentsBeforeOptimisticClear = [...browserCommentsRef.current];
        }
        // Recovered worktree drafts can now live in an existing task. Resolve
        // their identity before optimistic clearing and ordinary slash dispatch,
        // on every retry. Home still owns resolution after creating its worktree.
        if (sourceSessionId && builtInSkillIntent) {
          if (!currentModelAgentKind) return;
          const rewritten = await rewriteBuiltInSkillDraftForSend({
            message: routedText,
            intent: builtInSkillIntent,
            agentKind: currentModelAgentKind,
            workingDir: sourceWorkingDir,
            deviceId: deviceLinkDeviceId ?? undefined,
            remoteHostId,
          });
          if (!isDataOwnerGenerationCurrent(dataOwnerAtOptimisticClear)) return;
          if (rewritten === null) {
            toast.error(t('settings.ghosts.page.creatorUnavailable'));
            return;
          }
          agentReferences = rebaseInlineRangesAfterSlashCommandRewrite(agentReferences, routedText, rewritten);
          pastedTextRanges = rebaseInlineRangesAfterSlashCommandRewrite(pastedTextRanges, routedText, rewritten);
          slashCommandRanges = rebaseInlineRangesAfterSlashCommandRewrite(slashCommandRanges, routedText, rewritten);
          routedText = rewritten;
        }
        let recentUsageMarked = false;
        const markRecentPluginUsage = () => {
          if (!usedGhost || recentUsageMarked || sourceRemoteGhosts) return;
          recentUsageMarked = true;
          void window.electronAPI.ghosts.markUsed(installedGhostStoragePart(usedGhost)).catch((error) => {
            log.warn(
              'failed to persist recent Plugin usage:',
              error instanceof Error ? error.message : String(error),
            );
          });
        };
        const clearSentComposer = (options?: { preserveNewerContent?: boolean }) => {
          const editorOwnsSource = editorOwnsSourceDraft({
            editorDestroyed: editor.isDestroyed,
            editorStorageKey: storageKeyForDraftRef.current,
            sourceStorageKey,
          });
          const isCurrentComposer =
            latestStorageKeyRef.current === sourceStorageKey && editorOwnsSource;
          // Local/SSH also clear immediately now. If the user kept typing on
          // the same session after that snapshot, leave the newer draft
          // untouched. A route switch is not "newer input": the reused editor
          // may still hold the source document because restoreNextDraft was
          // deferred for voice stop/refine/send.
          if (
            !options?.preserveNewerContent &&
            !optimisticallyClearRemoteComposer &&
            isCurrentComposer &&
            !isComposerSendSnapshotCurrent(
              sendSnapshot,
              editor.getJSON(),
              latestAttachmentsRef.current,
              browserCommentsRef.current,
            )
          ) {
            return;
          }
          if (!isCurrentComposer) {
            if (!optimisticallyClearRemoteComposer) {
              if (editorOwnsSource) {
                isRestoringRef.current = true;
                try {
                  editor.commands.clearContent(true);
                } finally {
                  isRestoringRef.current = false;
                }
                historyIndexRef.current = -1;
                hydratedHistoryDocumentRef.current = null;
                draftRef.current = null;
              }
              if (sourceStorageKey) clearComposerDraft(sourceStorageKey);
              return;
            }
            if (!options?.preserveNewerContent || !sourceStorageKey) {
              if (sourceStorageKey) clearComposerDraft(sourceStorageKey);
              return;
            }
            // The original ChatInput may have unmounted after a session switch,
            // but the old storage slot can already contain newer text/files from
            // another mounted composer. Remove only the click-time fragment;
            // never clear that whole slot from a stale continuation.
            const currentDraft = getComposerDraft(sourceStorageKey);
            if (!currentDraft) return;
            const next = removeRemoteOptimisticDraftFragment(
              {
                text: currentDraft.text,
                attachments: currentDraft.attachments,
                browserComments: currentDraft.browserComments ?? [],
              },
              {
                text: documentBeforeOptimisticClear,
                attachments: attachmentsBeforeOptimisticClear,
                browserComments: commentsBeforeOptimisticClear,
              },
            );
            const changed =
              next.text !== currentDraft.text ||
              next.attachments.length !== currentDraft.attachments.length ||
              next.attachments.some((file, index) => file !== currentDraft.attachments[index]) ||
              next.browserComments.length !== (currentDraft.browserComments ?? []).length ||
              next.browserComments.some(
                (comment, index) => comment !== (currentDraft.browserComments ?? [])[index],
              );
            if (!changed) return;
            saveComposerDraft(
              sourceStorageKey,
              {
                ...currentDraft,
                text: next.text,
                attachments: [...next.attachments],
                browserComments: [...next.browserComments],
              },
              { silent: true, preserveRemoteOptimisticRecovery: true },
            );
            return;
          }
          if (options?.preserveNewerContent) {
            const currentDocument = editor.getJSON();
            const next = removeRemoteOptimisticDraftFragment(
              {
                text: currentDocument,
                attachments: latestAttachmentsRef.current,
                browserComments: browserCommentsRef.current,
              },
              {
                text: documentBeforeOptimisticClear,
                attachments: attachmentsBeforeOptimisticClear,
                browserComments: commentsBeforeOptimisticClear,
              },
            );
            const changed =
              next.text !== currentDocument ||
              next.attachments.length !== latestAttachmentsRef.current.length ||
              next.attachments.some(
                (file, index) => file !== latestAttachmentsRef.current[index],
              ) ||
              next.browserComments.length !== browserCommentsRef.current.length ||
              next.browserComments.some(
                (comment, index) => comment !== browserCommentsRef.current[index],
              );
            if (!changed) return;
            isRestoringRef.current = true;
            try {
              if (next.text !== currentDocument) {
                if (next.text) editor.commands.setContent(next.text);
                else editor.commands.clearContent(true);
              }
            } finally {
              isRestoringRef.current = false;
            }
            // restoreFiles is intentionally additive for failure recovery;
            // this branch is a successful deferred acceptance and must remove
            // the click-time attachments while retaining only newer input.
            clearFiles();
            restoreFiles(next.attachments);
            browserCommentsRef.current = [...next.browserComments];
            setBrowserComments([...next.browserComments]);
            if (sourceStorageKey) {
              const existing = getComposerDraft(sourceStorageKey);
              saveComposerDraft(
                sourceStorageKey,
                {
                  text: next.text,
                  attachments: [...next.attachments],
                  quotes: existing?.quotes ?? [],
                  browserComments: [...next.browserComments],
                },
                { silent: true, preserveRemoteOptimisticRecovery: true },
              );
            }
            return;
          }
          // Suppress onUpdate's draft-save during clearContent so we don't write a
          // transient empty-doc entry that we're about to drop.
          isRestoringRef.current = true;
          try {
            editor.commands.clearContent(true);
          } finally {
            isRestoringRef.current = false;
          }
          clearFiles();
          browserCommentsRef.current = [];
          setBrowserComments([]);
          historyIndexRef.current = -1;
          hydratedHistoryDocumentRef.current = null;
          draftRef.current = null;
          if (sourceStorageKey) clearComposerDraft(sourceStorageKey);
        };
        let optimisticComposerRestored = false;
        const immediateRestoreClientId =
          typeof crypto?.randomUUID === 'function'
            ? `local-restore:${crypto.randomUUID()}`
            : `local-restore:${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const restoreOptimisticallyClearedComposer = (
          clientId = immediateRestoreClientId,
          {
            updateLive = true,
            recoveryBatch,
          }: { updateLive?: boolean; recoveryBatch?: object } = {},
        ) => {
          if (
            !documentBeforeOptimisticClear ||
            optimisticComposerRestored ||
            !sourceStorageKey ||
            (dataOwnerAtOptimisticClear &&
              !isDataOwnerGenerationCurrent(dataOwnerAtOptimisticClear))
          ) {
            return;
          }
          optimisticComposerRestored = true;
          const isCurrentComposer =
            latestStorageKeyRef.current === sourceStorageKey &&
            storageKeyForDraftRef.current === sourceStorageKey &&
            !editor.isDestroyed;
          const restored = restoreRemoteOptimisticDraft(
            sourceStorageKey,
            {
              clientId,
              ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
              text: tiptapDocHasContent(documentBeforeOptimisticClear)
                ? documentBeforeOptimisticClear
                : null,
              attachments: attachmentsBeforeOptimisticClear,
              browserComments: commentsBeforeOptimisticClear,
            },
            isCurrentComposer
              ? {
                  text: isEditorEmpty(editor) ? null : editor.getJSON(),
                  attachments: latestAttachmentsRef.current,
                  browserComments: browserCommentsRef.current,
                }
              : undefined,
            recoveryBatch ? { recoveryBatch } : undefined,
          );
          if (!updateLive || !isCurrentComposer) return;
          const composerWasFocused = editor.isFocused;
          isRestoringRef.current = true;
          try {
            if (restored.text && tiptapDocHasContent(restored.text)) {
              editor.commands.setContent(restored.text);
            } else {
              editor.commands.clearContent(true);
            }
            if (composerWasFocused) editor.commands.focus('end');
          } finally {
            isRestoringRef.current = false;
          }
          restoreFiles(restored.attachments);
          const restoredComments = [...(restored.browserComments ?? [])];
          browserCommentsRef.current = restoredComments;
          setBrowserComments(restoredComments);
        };
        const onRemoteOptimisticFailure = optimisticallyClearRemoteComposer
          ? (clientId: string, error?: unknown) => {
              if (isRemoteOptimisticSessionPurgedError(error)) {
                // The user deleted/archived this task while the click-time
                // payload was still hydrating or waiting in the outbox. Mark
                // the transition settled without resurrecting its draft.
                optimisticComposerRestored = true;
                return;
              }
              const isDataOwnerBoundary = isRemoteOptimisticDataOwnerBoundaryError(error);
              restoreOptimisticallyClearedComposer(clientId, {
                updateLive: !isDataOwnerBoundary,
                ...(isDataOwnerBoundary ? { recoveryBatch: error as object } : {}),
              });
              if (!isDataOwnerBoundary && error !== undefined) {
                log.warn(
                  'remote optimistic send failed after reconnect:',
                  error instanceof Error ? error.message : String(error ?? ''),
                );
              }
            }
          : undefined;
        const releaseRemoteComposerTransition =
          optimisticallyClearRemoteComposer && sourceSessionId && onRemoteOptimisticFailure
            ? makerChatStore.beginRemoteOptimisticComposerTransition(
                sourceSessionId,
                filesToSend,
                onRemoteOptimisticFailure,
              )
            : () => {};
        const onDeferredAccepted = () => {
          if (optimisticallyClearRemoteComposer) {
            // 缺 workingDir 的第一次尝试会返回 false，并把远程 composer 恢复回来。
            // 补选目录后若真正受理，需要开启一轮新的失败恢复资格，再只清掉原草稿；
            // 否则后续 outbox 永久失败会因为 optimisticComposerRestored=true 而无法恢复。
            optimisticComposerRestored = false;
            clearSentComposer({ preserveNewerContent: true });
          } else {
            // Folder-picker / deferred local accept: the first attempt already
            // restored the click-time draft. Clear it now, but keep any newer
            // edits the user typed while the picker was open.
            clearSentComposer({ preserveNewerContent: true });
          }
          markRecentPluginUsage();
        };
        const restoreRemoteComposerAndRelease = () => {
          try {
            if (sourceSessionId) restoreOptimisticallyClearedComposer();
          } finally {
            releaseRemoteComposerTransition();
          }
        };
        // Click-time composer must disappear before any await that can surface
        // the user bubble. Device-link already did this; local/SSH used to wait
        // until onSend resolved, so the same text sat in both the transcript
        // and the composer while enqueue / effort / slash / auth settled.
        // Home owns the asynchronous creation handoff: onSend returns false
        // while it is still creating the session, then clears the draft itself.
        // Keep that draft intact instead of clearing and restoring it as though
        // an existing-session send had failed.
        if (sourceSessionId) {
          try {
            clearSentComposer();
          } catch (error) {
            restoreRemoteComposerAndRelease();
            throw error;
          }
          dispatchSendClearedKeysRef.current.add(sendInFlightKey);
          if (lockCurrentComposer && storageKeyForDraftRef.current === sourceStorageKey) {
            setAllowTypeDuringSend(true);
          }
        }
        if (
          optimisticallyClearRemoteComposer &&
          sourceSessionId &&
          onRemoteOptimisticFailure &&
          agentReferences.length > 0
        ) {
          try {
            agentReferences =
              await resolveSerializedSessionMessageReferencesForSend(agentReferences);
          } catch (error) {
            restoreRemoteComposerAndRelease();
            log.warn(
              'remote optimistic reference hydration failed:',
              error instanceof Error ? error.message : String(error),
            );
            return;
          }
          if (
            !isRemoteOptimisticComposerTransitionActive(sourceSessionId, onRemoteOptimisticFailure)
          ) {
            // /clear restores the click-time draft through the normal caller
            // path; purge has already marked the callback as a no-op above.
            restoreRemoteComposerAndRelease();
            return;
          }
        }
        let result: boolean | void;
        let effortForSend = sendEffort;
        try {
          if (sessionId) {
            const coordinator = effortChangeCoordinatorRef.current;
            let runtimeSettled = false;
            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                coordinator.awaitRuntimeSettled(sessionId).then(() => {
                  runtimeSettled = true;
                }),
                new Promise<void>((resolve) => {
                  timeoutId = setTimeout(resolve, 5000);
                }),
              ]);
            } finally {
              if (timeoutId !== undefined) clearTimeout(timeoutId);
            }

            // 不把 timeout 写成全局 dirty：若迟到的是「持久化失败、runtime 尚未触碰」，旧实现
            // 会永久阻断后续发送。当前这次发送直接失败；下一次会重新等待真实 settle 结果。
            if (!runtimeSettled) {
              toast.error(t('newChat.chatInput.effortRuntimeDirty'));
              restoreRemoteComposerAndRelease();
              return;
            }
            // onSend is the click-time closure and still targets the source
            // session. A route change while effort settles (or while voice
            // refine was deferred) must not cancel that pinned send; clearing
            // the live composer is gated separately so session B's draft is
            // never wiped.
            if (coordinator.isRuntimeDirty(sessionId)) {
              toast.error(t('newChat.chatInput.effortRuntimeDirty'));
              restoreRemoteComposerAndRelease();
              return;
            }
            // 等待 commit 后，闭包里的 activeEffort 可能仍是旧 props；以该 session 已提交的
            // 选择发送，保证本 turn 与 UI/SQLite 的 effort 相同。
            effortForSend = coordinator.getCommittedEffort(sessionId) ?? sendEffort;
          }
          clearComposerTypingActivity();
          result = await onSend(
            routedText,
            sendModel,
            effortForSend,
            activePermissionMode,
            filesToSend,
            mentionsToSend,
            {
              deliveryMode,
              providerId: sendProviderId,
              ...(managedSourceRecovery ? { managedSourceRecovery: true } : {}),
              ...(canAttemptBaselineRecovery ? { baselineRecovery: true } : {}),
              ...(builtInSkillIntent
                ? {
                    builtInSkillIntent: {
                      ...builtInSkillIntent,
                      commandName: leadingSlashInvocation(routedText)?.name ?? builtInSkillIntent.commandName,
                    },
                  }
                : {}),
              ...(hasQuotes ? { quotesEncoded: true } : {}),
              ...(agentReferences.length > 0 ? { agentReferences } : {}),
              ...(pastedTextRanges.length > 0 ? { pastedTextRanges } : {}),
              slashCommandRanges,
              ...(selectedSlashCommand ? { selectedSlashCommand } : {}),
              ...(usedGhost ? { onAccepted: markRecentPluginUsage } : {}),
              ...(onRemoteOptimisticFailure ? { onRemoteOptimisticFailure } : {}),
              onDeferredAccepted,
              ...(sourceSessionId ? { annotationBurnFailure: 'abort' as const } : {}),
            },
          );
        } catch (error) {
          restoreRemoteComposerAndRelease();
          log.warn('send rejected:', error instanceof Error ? error.message : String(error));
          return;
        }
        if (result === false) {
          restoreRemoteComposerAndRelease();
          return;
        }
        if (!sourceSessionId) clearSentComposer();
        releaseRemoteComposerTransition();
        markRecentPluginUsage();
      } finally {
        dispatchSendInFlightKeysRef.current.delete(sendInFlightKey);
        dispatchSendClearedKeysRef.current.delete(sendInFlightKey);
        if (lockCurrentComposer && storageKeyForDraftRef.current === sourceStorageKey) {
          setSendDispatchInFlight(false);
          setAllowTypeDuringSend(false);
        }
        finishAgentSendDispatch();
      }
    },
    [
      editor,
      disabled,
      sendBlocked,
      sessionModelLoading,
      waitForFolders,
      folderTransfers.hasPending,
      sessionId,
      onSend,
      activeModel,
      sendModel,
      sendEffort,
      activePermissionMode,
      sendProviderId,
      selectedSourceDisconnected,
      canAttemptBaselineRecovery,
      canRecoverManagedSource,
      fastMode,
      hasAttachments,
      attachments,
      clearFiles,
      restoreFiles,
      storageKey,
      deviceLinkDeviceId,
      remoteHostId,
      t,
      currentModelAgentKind,
      enforceConnectedSourceGate,
      providers,
      remoteProviders.unsupported,
      remoteModelListBlocked,
      sendRoutesOwnModel,
      remoteModelListStatus,
      sshCodexHostId,
      sshCodexProviders.status,
      sshCodexSourceUnsupported,
      confirmDialog,
      navigate,
      planModeEntry,
      captureSendFocusForRestore,
      slashCommandsReady,
      mergedCommands,
    ],
  );
  useEffect(() => {
    dispatchSendRef.current = dispatchSend;
  }, [dispatchSend]);

  const handleQueueSteer = useCallback(
    async (clientId: string) => {
      if (!onQueueSteer) return false;
      return onQueueSteer(clientId);
    },
    [onQueueSteer],
  );
  const queueEditActive = Boolean(queueEditingClientId && onQueueEditSubmit);
  const submitQueueEdit = useCallback(async () => {
    if (
      !editor ||
      editor.isDestroyed ||
      !queueEditingClientId ||
      !onQueueEditSubmit ||
      disabled ||
      sendDispatchInFlight ||
      voiceBusyOnCurrentComposer
    ) {
      return;
    }
    if ((folderTransfers.hasPending || waitingForFoldersRef.current) &&
        (!(await waitForFolders()) || editor.isDestroyed)) return;
    const content = serializeEditorContent(editor);
    const completedAttachments = [...latestAttachmentsRef.current];
    if (content.text.trim().length === 0 && completedAttachments.length === 0) return;

    setSendDispatchInFlight(true);
    try {
      const saved = await onQueueEditSubmit(queueEditingClientId, content, completedAttachments);
      if (!saved) toast.error(t('ipcError.INTERNAL'));
    } catch (error) {
      log.warn('queue edit rejected:', error instanceof Error ? error.message : String(error));
      toast.error(
        isAnnotationBurnInError(error)
          ? t('chat.media.annotateBurnFailedNotSaved')
          : t(mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' })),
      );
    } finally {
      setSendDispatchInFlight(false);
    }
  }, [
    disabled,
    editor,
    onQueueEditSubmit,
    queueEditingClientId,
    sendDispatchInFlight,
    waitForFolders,
    folderTransfers.hasPending,
    t,
    voiceBusyOnCurrentComposer,
  ]);

  const acceptPromptRecommendation = useCallback((): boolean => {
    if (
      !editor ||
      editor.isDestroyed ||
      !showRecommendationRef.current ||
      !recommendedPromptRef.current ||
      !composerFullyEmptyRef.current() ||
      composerMutationLockedRef.current
    ) {
      return false;
    }
    const prompt = recommendedPromptRef.current;
    const activeRecommendation = recommendationRef.current;
    // 与 Tab 接受保持同一消费顺序：先撤 overlay，再同步写入正文，让本次点击
    // 复用完整发送链；若后续预检失败，推荐词仍作为普通草稿留在输入框供重试。
    showRecommendationRef.current = false;
    if (sessionId && activeRecommendation) {
      dismissPromptRecommendation(sessionId, activeRecommendation.revision);
    }
    editor.view.dispatch(editor.state.tr.insertText(prompt));
    editor.commands.focus('end');
    return true;
  }, [editor, sessionId]);
  acceptPromptRecommendationRef.current = acceptPromptRecommendation;

  const handleClickSend = useCallback(
    async (deliveryMode: MessageDeliveryMode = 'queue') => {
      if (queueEditActive) {
        await submitQueueEdit();
        return;
      }
      if (voiceBusyOnCurrentComposer) {
        const currentCanSend = !isEditorEmpty(editor) || hasPreparedOrPendingAttachments;
        if (!voiceInput.isListening && !currentCanSend && voiceInput.draftText.trim().length === 0)
          return;
        if (voiceInputStopAndSendPromiseRef.current) {
          await voiceInputStopAndSendPromiseRef.current;
          return;
        }
        const stopAndSend = (async () => {
          try {
            await handleVoiceInputStop({ waitForRefinement: true });
          } catch {
            // Voice stop failures already surface through the voice input UI.
            // Do not send the pre-existing draft/attachments when transcription
            // failed after the user pressed Send.
            return;
          }
          await dispatchSend(deliveryMode);
        })().finally(() => {
          if (voiceInputStopAndSendPromiseRef.current === stopAndSend) {
            voiceInputStopAndSendPromiseRef.current = null;
          }
        });
        voiceInputStopAndSendPromiseRef.current = stopAndSend;
        await stopAndSend;
        return;
      }
      acceptPromptRecommendation();
      await dispatchSend(deliveryMode);
    },
    [
      acceptPromptRecommendation,
      dispatchSend,
      editor,
      handleVoiceInputStop,
      hasPreparedOrPendingAttachments,
      queueEditActive,
      submitQueueEdit,
      voiceBusyOnCurrentComposer,
      voiceInput.draftText,
      voiceInput.isBusy,
      voiceInput.isListening,
    ],
  );
  // Entry points that send "like the Send button" (long-press release, submit
  // commands, programmatic submit requests) follow the running-turn default;
  // keyboard intents pass their own mode through voiceInputStopAndSendRef.
  const handleDefaultSend = useCallback(
    () => handleClickSend(defaultDeliveryMode),
    [handleClickSend, defaultDeliveryMode],
  );
  useEffect(() => {
    voiceInputStopAndSendRef.current = handleClickSend;
    composerSubmitRequestSendRef.current = handleDefaultSend;
  }, [handleClickSend, handleDefaultSend]);

  // 别处的一键动作 (截图「翻译」等) 已把草稿写好并请求发送: 等编辑器与附件同步到位,
  // 按普通发送键同一路径发一次; 发送中 / 语音占用时与键盘输入同锁, 稍后再试直到过期。
  useEffect(() => {
    if (!editor || !storageKey) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = () => {
      timer = null;
      const request = peekComposerSubmitRequest(storageKey);
      if (!request || editor.isDestroyed) return;
      const ready =
        composerCanSubmitRef.current &&
        !!composerSubmitRequestSendRef.current &&
        !(sessionId && hasPendingAgentSendDispatch(sessionId)) &&
        !composerMutationLockedRef.current &&
        !isEditorEmpty(editor) &&
        latestAttachmentsRef.current.some((file) => file.url === request.attachmentUrl);
      if (ready) {
        takeComposerSubmitRequest(storageKey);
        void composerSubmitRequestSendRef.current?.();
        return;
      }
      timer = setTimeout(attempt, 100);
    };
    const off = subscribeComposerSubmitRequest(storageKey, () => {
      if (timer) clearTimeout(timer);
      attempt();
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [editor, storageKey, sessionId]);

  // ── Model / effort / permission / folder callbacks (unchanged) ─────
  // ---------------------------------------------------------------------------
  // Server-first handlers: persist to server FIRST, then update UI on success.
  // On failure the UI stays unchanged so it always reflects the persisted state.
  // ---------------------------------------------------------------------------

  // 记每个 modelId 上一次显式选过的 effort, 切回来时优先恢复。
  // 场景: A 支持 [low,high,max], B 只支持 [low]。在 A 选 max → 切到 B (强制落到 low)
  // → 再切回 A, 应该恢复 max 而不是停在 low。仅 ChatInput 实例生命周期内有效;
  // 跨实例 / 跨重启的持久化由调用方通过 rememberedEffortByModel + onRememberedEffortChange
  // 注入 (NewMakerDraftRoute 走 newMakerDraft store)。
  const effortByModelRef = useRef<Map<string, Effort>>(new Map());
  const effortChangeCoordinatorRef = useRef(getEffortChangeCoordinator());
  const localRuntimeSwitchSeqBySessionRef = useRef(new Map<string, number>());

  useLayoutEffect(() => {
    if (!sessionId || initialEffort === undefined) return;
    if (deviceLinkDeviceId ?? getSessionDeviceId(sessionId)) return;
    // 其它窗口 / 控制路径的 sessions:patched 会更新 SSoT props；同步刷新本地 commit
    // cache，并使先前本机发布的旧 runtime attempt 失效，避免迟到完成覆盖外部终态。
    effortChangeCoordinatorRef.current.adoptExternalEffort(
      sessionId,
      initialEffort ?? '',
      (targetSessionId, effort) => window.electronAPI.maker.setEffort(targetSessionId, effort),
    );
  }, [deviceLinkDeviceId, initialEffort, sessionId]);

  // 优先级: 外部 store > 本实例 ref。两份独立来源, 保证即便外部 store 还没回灌
  // (异步 sanitize 完成前) 本实例切换也不丢记忆。
  const getRememberedEffort = useCallback(
    (modelId: string): Effort | undefined => {
      return rememberedEffortByModel?.[modelId] ?? effortByModelRef.current.get(modelId);
    },
    [rememberedEffortByModel],
  );
  const setRememberedEffort = useCallback(
    (modelId: string, effort: Effort): void => {
      effortByModelRef.current.set(modelId, effort);
      onRememberedEffortChange?.(modelId, effort);
    },
    [onRememberedEffortChange],
  );

  // 解析某模型的 effort 档 / 默认档 —— **本地显式来源按 (provider, agent, model) 精确查目录**。
  // picker 用的 deriveModelsFromProviders 是跨来源 first-wins，并不适合运行时能力解析：Pi BYOM
  // 与内置来源复用 model id 时，二者可有不同的显式 effort 子集。没有来源上下文的旧入口才保留
  // 拍平回退。device-link 远程会话仍按被控端能力(getModelById(id, deviceId))，行为不变。
  const resolveModelEfforts = useCallback(
    (
      modelId: string,
      providerId?: string | null,
      targetAgentKind?: AgentKind,
    ): { efforts: readonly Effort[]; defaultEffort: Effort | null } => {
      if (catalogDeviceId) {
        // 被控端 per-provider 真目录优先（与 modelFastSupported 同一数据源）。控制端
        // 拍平 capabilities 镜像是首帧/旧被控端的兑底，陈旧或查不到时返回空 efforts
        // 会被上游当成「固定档」拟成 null/占位快照（远程切模假「低」根因）。
        if (providerId) {
          const kinds: readonly AgentKind[] = targetAgentKind
            ? [targetAgentKind]
            : currentModelAgentKind
              ? [currentModelAgentKind]
              : ['claude-code', 'codex', 'pi'];
          for (const kind of kinds) {
            const scoped = resolveProviderModelEfforts({
              providers,
              providerId,
              modelId,
              agentKind: kind,
            });
            if (scoped) return scoped;
          }
        }
        // 镜像（首帧/旧被控端兑底）只聚合 cc/codex，pi 恒查不到——再补三份被控端
        // 能力缓存清单，避免把 pi 模型误判成空档位「固定档」。
        const m =
          getModelById(modelId, catalogDeviceId) ??
          (['cc', 'codex', 'pi'] as const)
            .flatMap((vendorKey) => getModelsForVendor(vendorKey, catalogDeviceId))
            .find((candidate) => candidate.id === modelId);
        return { efforts: m?.efforts ?? [], defaultEffort: m?.defaultEffort ?? null };
      }
      const kinds: readonly AgentKind[] = targetAgentKind
        ? [targetAgentKind]
        : currentModelAgentKind
          ? [currentModelAgentKind]
          : ['claude-code', 'codex', 'pi'];
      if (providerId) {
        for (const kind of kinds) {
          const scoped = resolveProviderModelEfforts({
            providers,
            providerId,
            modelId,
            agentKind: kind,
          });
          if (scoped) return scoped;
        }
        // 显式目标来源却找不到对应条目时 fail closed，不能回退到同 id 的另一来源能力。
        return { efforts: [], defaultEffort: null };
      }
      for (const kind of kinds) {
        const found = deriveModelsFromProviders(providers, kind).find((x) => x.id === modelId);
        if (found) return { efforts: found.efforts, defaultEffort: found.defaultEffort ?? null };
      }
      const legacy = getModelById(modelId);
      return { efforts: legacy?.efforts ?? [], defaultEffort: legacy?.defaultEffort ?? null };
    },
    [catalogDeviceId, currentModelAgentKind, providers],
  );

  // 解析切到某 (供应商, 模型) 时应恢复的 fast —— 先读 (agent, model) 全局预设,再按目标来源
  // capability 校验;不支持 Fast → 恒 false。device-link 已创建会话通过被控端
  // 全局预设镜像参与:handleProviderChange 的远程分支用它把 fast 经隧道
  // (onFastModeChange → makerChatStore.setFastMode)推给被控端,与本地分支同口径。
  // 某 (模型, 来源) 是否支持 Fast —— 统一走 resolveFastSupported(本地 + device-link 同一套共享逻辑;
  // device-link 用被控端隧道 providers 现查 per-provider,旧被控端回退拍平 caps;控制端不另写远程判断)。
  // capabilities 按当前模型所属 agent 选(两 hook 已按 deviceLinkDeviceId 作用域)。
  const modelFastSupported = useCallback(
    (targetModelId: string, providerId: string | null, fastMode?: boolean | 'ultrafast'): boolean =>
      resolveFastSupported({
        deviceId: catalogDeviceId,
        deviceProviders: remoteProviders.providers,
        localProviders: providers,
        capabilities:
          currentModelAgentKind === 'codex'
            ? codexCaps.capabilities
            : currentModelAgentKind === 'pi'
              ? piCaps.capabilities
              : ccCaps.capabilities,
        providerId,
        modelId: targetModelId,
        agentKind: currentModelAgentKind,
        fastMode,
      }),
    [
      catalogDeviceId,
      remoteProviders.providers,
      providers,
      currentModelAgentKind,
      ccCaps.capabilities,
      codexCaps.capabilities,
      piCaps.capabilities,
    ],
  );

  const resolveFast = useCallback(
    (targetModelId: string, providerId: string | null): boolean | 'ultrafast' => {
      // providerId 只用于来源 capability 与旧 v2 兼容回退;新预设按 (agent, model) 跨来源共享。
      // 无 providerId / device-link(modelMemory 为 undefined)→ false,且不掺控制端本机记忆。
      if (!currentModelAgentKind || !providerId || !modelMemory) return false;
      const rememberedFast = modelMemory.getFast(currentModelAgentKind, providerId, targetModelId) ?? false;
      return modelFastSupported(targetModelId, providerId, rememberedFast) ? rememberedFast : false;
    },
    [currentModelAgentKind, modelMemory, modelFastSupported],
  );

  const syncSessionDraftModelPrefs = useCallback(
    (
      modelId: string,
      patch: { effort?: Effort; fast?: boolean | 'ultrafast' },
      opts: {
        activeProviderId?: string | null;
        memoryProviderId?: string | null;
        remoteDeviceId?: string;
        /** 跨引擎换模时写目标 Agent 的草稿槽,缺省用当前任务引擎。 */
        agentKind?: AgentKind;
        /** 已有任务里换模 / 换来源时为 true,下次新建跟随这次选择。只改思考档 / Fast 保持 false。 */
        markModelChoice?: boolean;
      } = {},
    ) => {
      const agentKind = opts.agentKind ?? currentModelAgentKind;
      if (!sessionId || !agentKind || !modelId || sshCodexHostId) return;
      const activeProviderId =
        opts.activeProviderId !== undefined ? opts.activeProviderId : selectedProviderId;
      const memoryProviderId =
        opts.memoryProviderId !== undefined ? opts.memoryProviderId : effectiveSourceId;
      // Agent 在另一台电脑运行的任务(本机任务,或被控电脑上的任务):模型属于那台的目录,不写回
      // 本机或被控电脑的新建任务记忆;档位与 Fast 只记进本机为那台电脑单独记的一份(换模后意图期
      // 调档也走这里)。
      if (agentDeviceId) {
        rememberCatalogModelPrefs(
          agentDeviceId,
          agentKind,
          memoryProviderId,
          modelId,
          patch,
          taskComputerModelMemory,
        );
        return;
      }
      const remoteDeviceId =
        opts.remoteDeviceId ?? getSessionDeviceId(sessionId) ?? deviceLinkDeviceId;
      const { markModelChoice, modelOnly, sourceUnknown, taskProviderId, draftProviderId } =
        resolveTaskModelSwitchDraftWrite({
          requestedMarkModelChoice: opts.markModelChoice === true,
          agentKind,
          currentAgentKind: currentModelAgentKind,
          activeProviderId,
          memoryProviderId,
          effectiveSourceId,
          initialProviderId,
        });
      if (!remoteDeviceId) {
        const vendor = agentKind === 'codex' ? 'codex' : agentKind === 'pi' ? 'pi' : 'cc';
        if (modelOnly) {
          // 只保护新建默认的模型 / 来源 / 其思考档；按 (引擎, 模型) 跨来源共享的档位与 Fast 预设
          // 是独立的既有行为，下面照常记录。
          patchVendorPrefsFromTaskModelSwitch(
            vendor,
            {
              model: modelId,
              providerId: draftProviderId,
              ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            },
            taskProviderId,
            (prefs) =>
              resolveDraftEffectiveProviderId({
                providers: localProviders.providers,
                agent: agentKind,
                model: prefs.model,
                providerId: prefs.providerId,
                chosenByUser: getDraft().modelChosenByVendor[vendor] === true,
                isModelEnabled,
              }),
          );
        } else if (!sourceUnknown) {
          // 来源不明时与远程分支一致：整次不写新建默认(连思考档也不写，payload 没有 model 时它会被
          // 当成草稿已存模型的档位)。
          const persistPrefs = markModelChoice
            ? patchVendorPrefs
            : patchVendorPrefsPreservingModelChoice;
          persistPrefs(vendor, {
            // 换模才带配对并打标记。本机只改思考档 / Fast 不写回活动模型,
            // 避免未打标用户把区域默认改成当前任务模型。
            ...(markModelChoice ? { model: modelId, providerId: activeProviderId ?? null } : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          });
        }
        if (memoryProviderId) {
          if (patch.effort !== undefined) {
            setProviderModelChoice(agentKind, memoryProviderId, modelId, patch.effort);
          }
          if (patch.fast !== undefined) {
            setProviderModelFast(agentKind, memoryProviderId, modelId, patch.fast);
          }
        }
        if (patch.effort !== undefined) setEffortForModel(modelId, patch.effort);
        if (patch.fast !== undefined) setFastModeForModel(modelId, patch.fast);
        return;
      }
      // 任务来源确认不了：被控端无从判断新建默认是否在同一来源，且迁移前的旧草稿没有选择标记可保护，
      // 这次活动写穿整个不下发。
      if (sourceUnknown) return;
      window.electronAPI.deviceLink
        .invoke(remoteDeviceId, 'maker:apply-new-maker-draft-pref', [
          {
            agent: agentKind,
            // 保持原来的隐式值：旧被控端按它直接写草稿，新被控端用 taskProviderId 自己决定写哪个来源。
            providerId: activeProviderId ?? '',
            modelId,
            active: true,
            markModelChoice,
            // 被控端按自己的新建默认判断是否写回;旧被控端忽略该字段,行为不变。
            ...(modelOnly && taskProviderId ? { taskProviderId } : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
          },
        ])
        .catch((err) => {
          log.warn('session draft model preference sync failed:', err);
        });
    },
    [sessionId, deviceLinkDeviceId, agentDeviceId, taskComputerModelMemory, currentModelAgentKind, selectedProviderId, effectiveSourceId, initialProviderId, sshCodexHostId, localProviders.providers],
  );

  const persistFastModeChange = useCallback(
    async (
      enabled: boolean | 'ultrafast',
      options?: { silent?: boolean; remoteDeviceId?: string },
    ): Promise<boolean> => {
      try {
        await onFastModeChange?.(enabled, options?.remoteDeviceId);
        return true;
      } catch (err) {
        log.warn('fast mode change failed:', err);
        if (!options?.silent) {
          toast.error(
            t(mapIpcErrorToI18nKey(err, { fallback: 'newChat.chatInput.remoteSwitchFailed' })),
          );
        }
        return false;
      }
    },
    [onFastModeChange, t],
  );

  /**
   * 返回值 = **这次 Fast 写入真的落下去了没有**(2026-08-17 review 第三轮 G2)。统一面板的
   * 三个「先应用、后清存储」入口(恢复推荐 / 删选中收藏 / 编辑选中收藏)按它决定要不要收尾:
   * 报假成功会让 override / 记忆 / 收藏被清掉,而任务还在旧配置上跑。其余调用方无视返回值。
   */
  const handleFastModeChange = useCallback(
    async (
      enabled: boolean | 'ultrafast',
      modelId = activeModel,
      effort = activeEffort,
      syncDraft = true,
      memoryProviderId = effectiveSourceId,
    ): Promise<boolean> => {
      if (settingsLocked) return false;
      // 切换意图期:Fast 改动是"更新意图"而不是改当前会话实时状态(否则普通
      // SET_FAST 链路会让 main 清意图、renderer 乐观态失配)。经 ref 调用——
      // performAgentSwitch 声明在本回调之后(TDZ)。
      if (sessionId && builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))!;
        // await 而非 fire-and-forget:意图重登记是不是真的成功,是这次 Fast 写入的唯一结果。
        return (
          (await performAgentSwitchRef.current(intent.target, intent.model, intent.providerId, {
            fastMode: enabled,
            effort: intent.effort as Effort | undefined,
            axesOnly: true,
          })) !== false
        );
      }
      const sourceRemoteDeviceId =
        (sessionId ? (deviceLinkDeviceId ?? getSessionDeviceId(sessionId)) : deviceLinkDeviceId) ??
        undefined;
      const persisted = await persistFastModeChange(enabled, {
        remoteDeviceId: sourceRemoteDeviceId,
      });
      if (!persisted) return false;
      if (modelId && currentModelAgentKind && memoryProviderId) {
        modelMemory?.setFast(currentModelAgentKind, memoryProviderId, modelId, enabled);
      }
      if (syncDraft && modelId) {
        syncSessionDraftModelPrefs(
          modelId,
          { effort, fast: enabled },
          { remoteDeviceId: sourceRemoteDeviceId },
        );
      }
      return true;
    },
    [
      sessionId,
      deviceLinkDeviceId,
      activeModel,
      activeEffort,
      currentModelAgentKind,
      effectiveSourceId,
      modelMemory,
      persistFastModeChange,
      syncSessionDraftModelPrefs,
      settingsLocked,
    ],
  );

  /**
   * 切模型前的上下文容量护栏(大窗口 → 小窗口场景)。
   * 分级语义见 shared/modelSwitchAssessment.ts。本机 overflow 由 host 交接换窗，
   * 不要再建议用户先 /compact —— 小窗口模型压整段历史同样会失败。
   * 返回 false 表示无法安全切换，调用方放弃本次选择。
   * Codex 同引擎切模交原生压缩；其它引擎占用未知/窗口未知时不拦，强制换窗线为 90%。
   */
  const confirmModelSwitchContextGuard = useCallback(
    async (
      newModelId: string,
      sourceRemoteDeviceId?: string,
      targetProviderId?: string | null,
      verifiedTargetContextWindow?: number,
      verifiedContextTokens?: number,
      requireDestructiveConfirmation = false,
      stagingSameAgentSelection = false,
    ): Promise<boolean | number> => {
      if (!sessionId) return true;
      // Main owns SSH Codex window protection and deferred application. A new/failed
      // task has no verified window yet; don't silently swallow its selection.
      if (remoteHostId && runtimeAgentKind === 'codex' && !requireDestructiveConfirmation) return true;
      const agentStatus = makerChatStore.getSnapshot(sessionId).agentStatus;
      const contextTokens = requireDestructiveConfirmation
        ? verifiedContextTokens
        : (verifiedContextTokens ?? agentStatus.contextTokens);
      const currentContextWindow = agentStatus.contextWindow;
      // 显式来源必须按完整 route 查窗口：同 model id 在不同 provider 可分别为 1M / 200K。
      // 无来源的旧 flat 入口才沿用设备能力缓存的 model-id 回退。
      const remoteDeviceId = sourceRemoteDeviceId ?? getSessionDeviceId(sessionId) ?? undefined;
      // Pi 目录窗口只是展示估值；只有明确声明最终 runtime 窗口护栏的新 host
      // 才能跳过控制端估值，并交给被控端 set_model + get_state 裁决。
      const remotePiWindowGuardSupported =
        remoteDeviceId === deviceLinkDeviceId &&
        (piCaps.capabilities as { supportsModelWindowSwitchGuard?: unknown } | null)
          ?.supportsModelWindowSwitchGuard === true;
      if (
        !requireDestructiveConfirmation &&
        !stagingSameAgentSelection &&
        remoteDeviceId &&
        runtimeAgentKind === 'pi' &&
        remotePiWindowGuardSupported &&
        !hostSupportsRemoteModelWindowRebuild
      ) {
        return true;
      }
      const targetAgentKind = stagingSameAgentSelection ? runtimeAgentKind : currentModelAgentKind;
      // Same-harness Codex preserves native history and owns downshift compaction.
      // Keep authoritative recovery confirmations and cross-harness handoffs intact.
      if (runtimeAgentKind === 'codex' && targetAgentKind === 'codex' && !requireDestructiveConfirmation) return true;
      const targetRouteProviderId =
        targetProviderId !== undefined && targetAgentKind
          ? effectiveSourceIdForModel(
              providers,
              targetProviderId,
              newModelId,
              targetAgentKind,
            )
          : null;
      const targetContextWindow =
        verifiedTargetContextWindow ??
        (targetProviderId !== undefined
          ? targetRouteProviderId && targetAgentKind
            ? resolveProviderModelContextWindow({
                providers,
                providerId: targetRouteProviderId,
                modelId: newModelId,
                agentKind: targetAgentKind,
              })
            : undefined
          : getModelById(newModelId, remoteDeviceId)?.contextWindow);
      const hasVerifiedTargetWindow =
        typeof targetContextWindow === 'number' &&
        Number.isFinite(targetContextWindow) &&
        targetContextWindow > 0;
      const hasVerifiedWindows =
        Number.isFinite(currentContextWindow) &&
        currentContextWindow > 0 &&
        hasVerifiedTargetWindow;
      const trustedContextTokens =
        typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens >= 0
          ? contextTokens
          : undefined;
      const hasVerifiedUsage = trustedContextTokens !== undefined;
      const acceptedWindow = stagingSameAgentSelection && hasVerifiedTargetWindow && hasVerifiedUsage
        ? targetContextWindow! : true;
      if (requireDestructiveConfirmation && (!hasVerifiedTargetWindow || !hasVerifiedUsage)) {
        return false;
      }
      if (
        remoteDeviceId &&
        runtimeAgentKind === 'pi' &&
        shouldBlockLegacyRemotePiModelWindowSwitch({
          hostGuardSupported: remotePiWindowGuardSupported,
          contextTokens,
          currentContextWindow,
          targetContextWindow,
        })
      ) {
        return false;
      }
      if (remoteHostId && agentStatus.isRunning) return false;
      // Main 的最终窗口确认属于权威破坏性请求，不得被旧 snapshot 的同窗/扩窗估值跳过。
      if (
        !requireDestructiveConfirmation &&
        hasVerifiedWindows &&
        targetContextWindow >= currentContextWindow
      ) {
        return acceptedWindow;
      }
      // Other SSH harnesses retain their existing admission until adapted separately.
      if (remoteHostId && (!hasVerifiedWindows || !hasVerifiedUsage)) return false;
      if (!requireDestructiveConfirmation && (!trustedContextTokens || trustedContextTokens <= 0)) {
        return acceptedWindow;
      }
      const contextTokensForAssessment = trustedContextTokens ?? 0;
      const verdict = assessModelSwitchContext({
        contextTokens: contextTokensForAssessment,
        targetContextWindow,
        // 切窗安全线独立于各 harness 的日常 auto-compaction 设置。
        autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
      });
      if (!requireDestructiveConfirmation && verdict.level === 'ok') return acceptedWindow;
      const fmtTokens = (n: number): string =>
        n >= 1_000_000
          ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
          : `${Math.round(n / 1000)}K`;
      const vars = {
        used: fmtTokens(contextTokensForAssessment),
        total: fmtTokens(targetContextWindow ?? 0),
        pct: verdict.projectedPct,
      };
      if (
        (remoteHostId || remoteDeviceId) &&
        (verdict.level === 'danger' || verdict.level === 'overflow')
      ) {
        if (!requireDestructiveConfirmation && hostSupportsRemoteModelWindowRebuild &&
            remoteDeviceId === deviceLinkDeviceId) {
          toast.warning(t('newChat.chatInput.modelSwitchContextGuard.condensedToast'), { duration: 4000 });
          return true;
        }
        toast.error(
          t('newChat.chatInput.modelSwitchContextGuard.overflowDescriptionRemote', vars),
          { duration: 5000 },
        );
        return false;
      }
      if (
        !requireDestructiveConfirmation &&
        (verdict.level === 'warn' || verdict.level === 'danger')
      ) {
        toast.warning(
          verdict.level === 'danger'
            ? t('newChat.chatInput.modelSwitchContextGuard.condensedToast')
            : t('newChat.chatInput.modelSwitchContextGuard.warnToast', vars),
          { duration: 4000 },
        );
        return acceptedWindow;
      }
      // Use the existing window acknowledgement so older local hosts also rebuild safely.
      toast.warning(t('newChat.chatInput.modelSwitchContextGuard.condensedToast'), { duration: 4000 });
      return targetContextWindow ?? true;
    },
    [
      sessionId,
      remoteHostId,
      t,
      providers,
      currentModelAgentKind,
      runtimeAgentKind,
      deviceLinkDeviceId,
      piCaps.capabilities,
      hostSupportsRemoteModelWindowRebuild,
    ],
  );

  const setModelWithFinalWindowConfirmation = useCallback(
    async (
      modelId: string,
      providerId: string | null | undefined,
      invoke: (
        confirmedContextWindow?: number,
      ) => Promise<{ deferred: boolean; superseded?: boolean } | undefined>,
    ): Promise<{
      accepted: boolean;
      result?: { deferred: boolean; superseded?: boolean };
    }> => {
      let result = await invoke();
      const finalPressure = result as {
        contextWindowConfirmationRequired?: unknown;
        contextTokensForConfirmation?: unknown;
      } | null;
      const requiredWindow = finalPressure?.contextWindowConfirmationRequired;
      if (typeof requiredWindow !== 'number' || requiredWindow <= 0) {
        return { accepted: true, result };
      }
      const accepted = await confirmModelSwitchContextGuard(
        modelId,
        undefined,
        providerId,
        requiredWindow,
        typeof finalPressure?.contextTokensForConfirmation === 'number'
          ? finalPressure.contextTokensForConfirmation
          : undefined,
        true,
      );
      if (accepted !== requiredWindow) return { accepted: false };
      result = await invoke(accepted);
      if (
        typeof (result as { contextWindowConfirmationRequired?: unknown } | null)
          ?.contextWindowConfirmationRequired === 'number'
      )
        return { accepted: false };
      return { accepted: true, result };
    },
    [confirmModelSwitchContextGuard],
  );

  // session-agent-switch 意图制:选中「只属于另一家引擎」的模型 → 只向 main 登记
  // 切换意图并乐观呈现(chip / 选择器立即跟随目标引擎),真正的交接、关旧引擎、
  // 边界行与重建全部推迟到下一条消息发送时刻由 send 事务执行——用户反复改选
  // 零成本,不反复切换/交接(2026-07-20 产品反馈)。effort / Fast 的目标值在此
  // 按目标引擎目录与 per-(引擎,来源,模型) 预设解析好,随意图带给 main,apply 时
  // 一并落库;renderer 不再做切换后补写。
  // handleModelChange / handleProviderChange 声明在本回调之后,经 ref 引用避免
  // TDZ(仅在"选回当前引擎"分支的调用时刻解引用)。
  const sameEngineReselectRef = useRef<{
    byProvider: (
      providerId: string,
      modelId: string,
      expectedRevision?: number,
      effort?: Effort,
      fastMode?: boolean | 'ultrafast',
    ) => void | boolean | Promise<void | boolean>;
    byModel: (
      modelId: string,
      expectedRevision?: number,
    ) => void | boolean | Promise<void | boolean>;
  }>({ byProvider: () => {}, byModel: () => {} });
  const performAgentSwitch = useCallback(
    async (
      targetAgentKind: 'claude-code' | 'codex' | 'pi',
      newModelId: string,
      providerId: string | null = null,
      // 意图期内的档位/Fast/思考开关改动经此显式覆盖(用户手选优先于记忆/默认解析)。
      overrides?: {
        effort?: Effort;
        fastMode?: boolean | 'ultrafast';
        /** Editing only axes keeps the existing route's window acknowledgement. */
        axesOnly?: boolean;
        /**
         * 远程 Agent:这一行属于哪台电脑的目录(null = 本机)。与任务当前所在电脑不同 = 连 Agent
         * 的运行位置一起换。不传 = 沿用已登记的换位置意图,没有就是位置不变。
         */
        agentDeviceId?: string | null;
        thinking?: boolean;
        onSwitchStaged?: (revision: number) => void;
      },
    ): Promise<boolean> => {
      // ★ 返回值 = **本端请求的完整配置真的落到会话上了没有**(2026-08-17 review 确立
      // 「登记成功才 true」;2026-08-19 review P2 再收紧一档)。此前本函数只返回 void,
      // 调用方(统一面板的跨引擎链路)拿不到结果,只能在「确认框过了」这一刻就返回
      // true —— 面板据此做的清理动作(恢复推荐清 override / 删收藏)会在事务其实失败或
      // 被拒时照样执行,把用户原来的配置抹掉。凡是「没把这次选择落到会话上」的出口一律
      // 返 false;登记成功但**权威回声显示 effort / Fast 已被别处改动**(见 apply-intent
      // 分支末尾的 isAgentSwitchEchoConfigConsistent)同样返 false —— 三元组落了不等于
      // 这份完整配置落了,调用方挂在 true 上的持久化收尾(清 override / 提交・删除收藏
      // 编辑 / 写收藏锚点)一律不做。只有完整配置原样成为权威意图 / 已应用才返 true。
      if (!sessionId || settingsLocked) return false;
      // 发送的引用水合 / 预检也可能 await。以同步登记的 session 级发送 token 为准，
      // 防止「先点发送、后选引擎」被异步准备反转成先登记切换再 maker:send。
      if (hasPendingAgentSendDispatch(sessionId)) return false;
      // 本次点选无论落到哪个分支(登记意图 / 撤销意图 / 立即切换),都算一次本端写入:
      // 在途的远程意图读回据此作废,不会用旧快照盖掉用户刚做的选择。
      const sourceSessionId = sessionId;
      const writeSeq = nextAgentSwitchWriteSeq(sourceSessionId);
      const intentRevAtSend = makerChatStore.getAgentSwitchIntentRev(sourceSessionId);
      const finishAgentSwitchOperation = beginAgentSwitchOperation(sourceSessionId);
      const exclusiveTurn = reserveAgentSwitchExclusive(sourceSessionId);
      try {
        await exclusiveTurn.ready;
        let confirmedContextWindow: number | undefined;
        // 远程 Agent:这次选择落在哪台电脑。左侧栏点了另一台电脑的目录就用那台;否则沿用已登记
        // 的换位置意图 —— 意图期内在同一份目录里改选,不能被当成原来那台的选择。与任务当前
        // 所在电脑相同 = 位置不变,不带给 main(旧被控端 / 内部调用同样不带)。被控电脑上的任务
        // 只在那台支持远程 Agent 时才带(null = 改回被控电脑)。
        const resolveRelocateTo = () => {
          const pendingAgentDeviceId =
            makerChatStore.getAgentSwitchIntent(sourceSessionId)?.agentDeviceId;
          const requestedAgentDeviceId =
            overrides?.agentDeviceId !== undefined ? overrides.agentDeviceId : pendingAgentDeviceId;
          return agentLocationAware &&
            requestedAgentDeviceId !== undefined &&
            requestedAgentDeviceId !== agentDeviceId
            ? requestedAgentDeviceId
            : undefined;
        };
        // Orca and capable owner-controlled hosts stage same-Harness picks. Keep
        // the window hint before registration, including same-id provider changes.
        // Effort/Fast edits of an already selected route do not need another hint.
        // Moving the Agent to another computer starts a fresh session with a handoff,
        // so the current window does not carry over and needs no preflight.
        if ((sessionOrcaRole || hostSupportsRemoteModelWindowRebuild) && resolveRelocateTo() === undefined &&
            targetAgentKind === runtimeAgentKind &&
            !overrides?.axesOnly &&
            (targetAgentKind !== currentModelAgentKind || newModelId !== activeModel ||
              providerId !== effectiveSourceId || makerChatStore.getAgentSwitchIntent(sourceSessionId))) {
          const proceed = await confirmModelSwitchContextGuard(
            newModelId, deviceLinkDeviceId ?? getSessionDeviceId(sourceSessionId),
            providerId, undefined, undefined, false, true,
          );
          if (!proceed || !isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current) ||
              writeSeq !== getAgentSwitchWriteSeq(sourceSessionId)) return false;
          if (typeof proceed === 'number') confirmedContextWindow = proceed;
        }
        const relocateTo = resolveRelocateTo();
        // 这一行来自当前没在显示的那份目录:档位与 Fast 已由面板按那份目录解析好,原样采用,
        // 不拿当前目录再解析一遍(同 id 模型两台电脑的档位 / Fast 能力可以不同)。
        const fromOtherCatalog =
          overrides?.agentDeviceId !== undefined &&
          overrides.agentDeviceId !== effectiveAgentDeviceId;
        // effort 档按**目标引擎 + 目标来源**目录解析（同 id 模型跨来源档位可不同）；浏览态
        // 悬浮面板写下的 per-(目标引擎,来源,模型) 预设在此恢复。
        const { efforts, defaultEffort } = resolveModelEfforts(
          newModelId,
          providerId,
          targetAgentKind,
        );
        const providerEffort =
          modelMemory && providerId
            ? modelMemory.getEffort(targetAgentKind, providerId, newModelId)
            : undefined;
        const newEffort =
          fromOtherCatalog && overrides?.effort
            ? overrides.effort
            : resolveRequestedEffort({
                requested: overrides?.effort,
                efforts,
                defaultEffort,
                activeEffort,
                providerEffort,
                rememberedEffort: getRememberedEffort(newModelId),
              });
        // Fast 目标值:目标 (来源,模型) 支持时按目标引擎全局预设,否则 false——
        // 旧引擎的 fastMode 不能原样带进新引擎。
        // 显式 override 也必须过目标能力门:意图期改选到不支持 Fast 的模型/来源时,
        // 旧 intent.fastMode=true 不能绕过 resolveFastSupported 写进新意图。
        const requestedFast = overrides?.fastMode ?? (
          providerId && modelMemory
            ? modelMemory.getFast(targetAgentKind, providerId, newModelId) ?? false
            : false
        );
        const fastCapable = resolveFastSupported({
          deviceId: deviceLinkDeviceId ?? undefined,
          deviceProviders: remoteProviders.providers,
          localProviders: providers,
          capabilities:
            targetAgentKind === 'codex'
              ? codexCaps.capabilities
              : targetAgentKind === 'pi'
                ? piCaps.capabilities
                : ccCaps.capabilities,
          providerId,
          modelId: newModelId,
          agentKind: targetAgentKind,
          fastMode: requestedFast,
        });
        const targetFast = fromOtherCatalog
          ? overrides?.fastMode ?? false
          : fastCapable ? requestedFast : false;
        // Pi 的思考开关意图：显式 override 优先，否则按目标 (引擎,来源,模型) 记忆，
        // 缺记忆按 UI 默认开；没有来源/记忆时不猜（不传该参）。
        const targetThinking =
          overrides?.thinking !== undefined
            ? overrides.thinking
            : providerId && modelMemory
              ? (modelMemory.getThinking?.(targetAgentKind, providerId, newModelId) ?? true)
              : undefined;

        // 会话级操作按来源路由:device-link 远程会话隧道到被控端(意图注册表与引擎
        // 交接都在那边),本机会话零变化直连本机 maker。
        // 远程分支用**稳定的** deviceLinkDeviceId 直连隧道,不走 makerApiFor 的
        // sessionId→deviceId 索引解析:该索引在 relay 瞬时重连窗口会被清空(见
        // stickySessionOrigin),此时远程会话会被误判成本机 → 打到控制端本机 maker,
        // 轻则「无此 session」,极小概率命中本机同 id 会话写错 pending intent。
        const switchApi = deviceLinkDeviceId
          ? makerApiForDevice(deviceLinkDeviceId)
          : makerApiFor(sourceSessionId);
        const switchOptions = {
          ...(relocateTo !== undefined ? { agentDeviceId: relocateTo } : {}),
          ...(!deviceLinkDeviceId && confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
        };
        const result = Object.keys(switchOptions).length > 0
          ? await switchApi.switchSessionAgent(
              sourceSessionId,
              targetAgentKind,
              newModelId,
              providerId,
              newEffort,
              targetFast,
              switchOptions,
              targetThinking,
            )
          : await switchApi.switchSessionAgent(
              sourceSessionId,
              targetAgentKind,
              newModelId,
              providerId,
              newEffort,
              targetFast,
              undefined,
              targetThinking,
            );
        // device-link 往返期间可以切到另一个任务:同一路由下 ChatInput 会带着新
        // sessionId 继续渲染,sameEngineReselectRef 等闭包也已指向新会话。旧会话的
        // 响应绝不能借最新的 ref 把模型/来源写进当前会话。
        if (!isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current)) return false;
        // 远程往返期间状态可能已被更新的选择超车:用户又点了一次(写序号变),或另一个
        // 控制端 / 被控端的权威 sessions:patched 先到(修订号变)。此时这次 ack 携带的是
        // **旧**选择,落下去会让选择器显示过期引擎,而被控端按新意图执行下一条消息。
        // 丢弃即可——被控端每次意图变更都会广播,权威值随 push 收敛。
        // 注意两类守卫作用域不同(见 resolveAgentSwitchAckAction):同引擎 no-op 的清除
        // 回流本就由本次调用引起,不能拿修订号变化把自己判成 stale。
        //
        // deferred 分支同理:main **先广播 sessions:patched(带 agentSwitchIntent)、后返回
        // invoke reply**,push 处理必然先于 ack 到达并把修订号推走 —— 单看修订号,每一次正常
        // 登记都会被自己的回声判成 stale(Chris 2026-08-19 实测「会话内换引擎整条链都不生效,
        // 但下一条消息还是切了」的主根因)。所以额外交出「此刻的权威值是不是逐字就是本次登记
        // 的那一份」:相等 = 变化来自本次登记的回声,应用它不会覆盖任何更新的外部选择。
        // 只比 target / model / providerId —— effort / fastMode 可能被 main 按目标引擎归一化后
        // 才投影(见 projectPendingAgentSwitchIntent),比它们会把合法回声误判成不匹配。
        //
        // providerId 还要再让一步:本端传 `null` 的语义是**「我没指定来源,跟随默认路由」**
        // (flat 退化行 / 意图期改选模型的分支),而 main 完全可以在登记时把它解析成一个
        // 具体来源再投影回来。此时严格相等会把每一次 null 调用都判成「被外部超车」,等于
        // 在那条路径上原样退回本次要修的 bug。所以:传了具体来源就必须逐字相等;传 null 时
        // 只认 target + model —— main 解析出什么来源,都是我这一份意图。
        // 「用户又点了一次」仍由写序号守卫独立覆盖,不靠这一维。
        const registeredIntent = makerChatStore.getAgentSwitchIntent(sourceSessionId);
        const registeredIntentMatchesCurrent =
          registeredIntent !== null &&
          registeredIntent.target === targetAgentKind &&
          registeredIntent.model === newModelId &&
          (providerId === null || registeredIntent.providerId === providerId) &&
          // 位置同样是这份意图的一部分:没换位置时 main 的投影也不带该字段。
          registeredIntent.agentDeviceId === relocateTo;
        const ackAction = resolveAgentSwitchAckAction({
          deferred: result.deferred === true,
          switched: result.switched,
          sameEngineRevision: result.sameEngineRevision,
          sameEngineSuperseded: result.sameEngineSuperseded,
          registeredIntentMatchesCurrent,
          freshness: {
            cancelled: false,
            writeSeqAtStart: writeSeq,
            writeSeqNow: getAgentSwitchWriteSeq(sourceSessionId),
            intentRevAtStart: intentRevAtSend,
            intentRevNow: makerChatStore.getAgentSwitchIntentRev(sourceSessionId),
          },
        });
        // 被更新的选择超车 → 这次点选没有落地(权威值属于后来那次),按「没切」上报:
        // 调用方的清理若按成功走,清掉的是**用户最新那次选择**对应的配置。
        if (ackAction === 'discard') return false;
        if (ackAction === 'apply-intent') {
          if (result.pendingSwitchRevision !== undefined) overrides?.onSwitchStaged?.(result.pendingSwitchRevision);
          // 意图已登记:乐观呈现目标引擎/模型/档位(独立 intent 覆盖
          // model/effort/provider/fast 显示,不改真实 reducer agentKind)。真切换
          // 在下一条消息发送时刻执行;turn 运行中额外提示旧 turn 不受影响。
          //
          // ★ 回声已匹配时**一个字段都不重写**(2026-08-19 review 两轮 P1 的合并收口):
          // 走到值匹配出口 = `sessions:patched` 权威回声已先于 ack 落进 store,此刻 store 里
          // 就是 main 的 pending intent 快照 —— 再用本端的旧值 note 一遍只可能把它改坏:
          //   · providerId:本端传 null(跟随默认路由)而 main 解析成了具体来源 → null 盖掉
          //     权威来源,意图期改选按错误路由走;
          //   · effort / fastMode:另一控制端在本次往返期间只改了同一 intent 的档位 / Fast
          //     (target/model/provider 不变,匹配判定刻意不比这两维)→ 本端旧
          //     newEffort/targetFast 盖掉外部权威值,选择器与下一条消息实际采用的配置分叉;
          //     本端自己的登记同理 —— main 可能按目标引擎归一化 effort 后才投影。
          // 且回声已经到过,不会再有第二次权威回流来纠正。回声未到(修订号未变的常规路径)
          // 才写本端解析值,稍后到达的权威回声会自然覆盖收敛。
          if (!registeredIntentMatchesCurrent) {
            makerChatStore.noteAgentSwitchIntent(sourceSessionId, targetAgentKind, {
              model: newModelId,
              providerId,
              effort: newEffort,
              fastMode: targetFast,
              ...(relocateTo !== undefined ? { agentDeviceId: relocateTo } : {}),
            });
          }
          // 跨引擎点选也是用户显式选模:记到目标 vendor,下次用该引擎新建跟随这次选择。
          // 真切换可能推迟到下一条消息,但选择已经做出。
          //
          // ★ 偏好同步与上面的 note-skip 同族(2026-08-19 review P2):回声已匹配时,写进
          // newMakerDraft / providerModelMemory / 远端 apply-new-maker-draft-pref 的也必须是
          // **权威快照里的值** —— 拿本端旧 newEffort / targetFast / providerId 去同步,另一
          // 控制端只改 effort / Fast(或 main 归一化 / 解析来源)的场景里,下一次新建任务会
          // 采用过期偏好,还会把权威值从偏好面盖掉。权威快照缺某字段(如不可调模型没有
          // effort)时该维**不写**,而不是回落本端旧值 —— 写一个 main 都没有的档同样是分叉。
          const authoritative = registeredIntentMatchesCurrent ? registeredIntent : null;
          const syncedEffort = authoritative ? authoritative.effort : newEffort;
          const syncedFast = authoritative ? authoritative.fastMode : targetFast;
          const syncedProviderId = authoritative ? authoritative.providerId : providerId;
          const syncedPatch = {
            ...(syncedEffort ? { effort: syncedEffort } : {}),
            ...(syncedFast !== undefined ? { fast: syncedFast } : {}),
          };
          // 换电脑的选择属于目标电脑的目录:不写进新建任务记忆,档位与 Fast 记进目标那份目录的
          // 记忆(意图期再调档同样落在这里;改回被控电脑时记进被控电脑的镜像)。
          if (relocateTo !== undefined) {
            rememberCatalogModelPrefs(
              relocateTo,
              targetAgentKind,
              syncedProviderId,
              newModelId,
              syncedPatch,
              taskComputerModelMemory,
            );
          } else {
            syncSessionDraftModelPrefs(newModelId, syncedPatch, {
              activeProviderId: syncedProviderId,
              memoryProviderId: syncedProviderId,
              remoteDeviceId: deviceLinkDeviceId ?? undefined,
              agentKind: targetAgentKind,
              markModelChoice: true,
            });
          }
          if (makerChatStore.getSnapshot(sourceSessionId).agentStatus.isRunning) {
            toast.success(
              t('newChat.chatInput.agentSwitch.deferred', {
                agent:
                  targetAgentKind === 'codex'
                    ? 'Codex'
                    : targetAgentKind === 'pi'
                      ? 'Pi'
                      : 'Claude Code',
                model: newModelId,
              }),
              { duration: 4000 },
            );
          }
          // ★ 完整配置权威性(2026-08-19 review P2 的最后一环):三元组回声匹配放行的是
          // 「这份变化来自本次登记」,但 effort / Fast 刻意不进匹配判据 —— 于是另一控制端
          // 在往返期间只改同一意图的档位 / Fast 时,走到这里的仍是「登记成功」。上面的
          // note-skip 与权威快照同步已保证**展示与偏好**不被本端旧值污染;这里再保证
          // **返回值**不撒谎:权威 effort / Fast 与本端这次请求不一致 = 本端的完整配置
          // 并没有成为会话将要采用的配置,按「未完整应用」返 false,调用方挂在成功上的
          // 持久化收尾(统一面板 onApplied 的清 override / 提交・删除收藏编辑,以及
          // onCrossEngineSelect 的收藏锚点写入)一律不做 —— 旧锚点由派生校验自然失效,
          // 不会出现「面板勾着一条配置早已不同的收藏」。
          return isAgentSwitchEchoConfigConsistent({
            authoritative,
            requestedEffort: newEffort,
            requestedFastMode: targetFast,
          });
        }
        if (ackAction === 'same-engine-reselect') {
          // 同引擎 no-op = 用户选回当前引擎:撤销展示意图(幂等,被控端可能已清并回流),
          // 再把这次点选当作普通的模型/来源切换应用到当前引擎。
          //
          // 这次 SET_MODEL 在被控端会走 applySetModelThenCancelAgentSwitchIntent —— 它
          // **无条件**清掉 pending intent 并广播 agentSwitchIntent:null。fire-and-forget
          // 的话,它可能在用户随后登记的新跨引擎意图之后才落地,把那次选择清掉(下一条
          // 消息就不切引擎了)。因此把完整异步调用也排进同一条会话串行链:后续的引擎切换
          // 必须等它发完才发出,顺序由链保证。
          const applied = providerId
            ? await sameEngineReselectRef.current.byProvider(
                providerId,
                newModelId,
                result.sameEngineRevision,
                newEffort,
                targetFast,
              )
            : await sameEngineReselectRef.current.byModel(newModelId, result.sameEngineRevision);
          // 被更新的选择超车(byProvider / byModel 自带修订号守卫)→ 同样按「没切」上报。
          if (applied === false) return false;
          makerChatStore.clearAgentSwitchIntent(sourceSessionId);
          return true;
        }
        // 立即切换路径(harness / registry 缺省兜底,生产不走):维持旧收敛语义。
        makerChatStore.noteAgentSwitched(sourceSessionId, targetAgentKind);
        if (relocateTo !== undefined) {
          rememberCatalogModelPrefs(relocateTo, targetAgentKind, providerId, newModelId, {
            effort: newEffort,
            fast: targetFast,
          }, taskComputerModelMemory);
        } else {
          syncSessionDraftModelPrefs(
            newModelId,
            { effort: newEffort, fast: targetFast },
            {
              activeProviderId: providerId,
              memoryProviderId: providerId,
              remoteDeviceId: deviceLinkDeviceId ?? undefined,
              agentKind: targetAgentKind,
              markModelChoice: true,
            },
          );
        }
        if (!result.engineReady) {
          toast.error(t('newChat.chatInput.agentSwitch.engineNotReady'), { duration: 4000 });
        }
        // 立即切换已经落库(noteAgentSwitched + 草稿同步):engineReady 只影响提示,
        // 不改变「这次选择已应用」这一事实。
        return true;
      } catch (err) {
        toast.error(
          t(mapIpcErrorToI18nKey(err, { fallback: 'newChat.chatInput.agentSwitch.failed' })),
        );
        // 切换事务抛错 = 没切成:调用方不得在此之上做「成功才做」的清理。
        return false;
      } finally {
        exclusiveTurn.release();
        finishAgentSwitchOperation();
      }
    },
    [
      sessionId,
      settingsLocked,
      sessionOrcaRole,
      runtimeAgentKind,
      currentModelAgentKind,
      activeModel,
      effectiveSourceId,
      confirmModelSwitchContextGuard,
      hostSupportsRemoteModelWindowRebuild,
      activeEffort,
      resolveModelEfforts,
      getRememberedEffort,
      t,
      providers,
      modelMemory,
      taskComputerModelMemory,
      deviceLinkDeviceId,
      agentLocationAware,
      agentDeviceId,
      effectiveAgentDeviceId,
      remoteProviders.providers,
      providers,
      ccCaps.capabilities,
      codexCaps.capabilities,
      piCaps.capabilities,
      syncSessionDraftModelPrefs,
    ],
  );
  // 声明顺序在 performAgentSwitch 之前的 handler(handleFastModeChange)经此 ref
  // 调用,避免 TDZ;每次渲染刷新指向最新闭包。
  const performAgentSwitchRef = useRef(performAgentSwitch);
  performAgentSwitchRef.current = performAgentSwitch;

  // ── 统一模型选择器 · 会话内形态(model-selector-unified M6)────────────────────
  // 旧的两步分段(先切引擎 tab、再选模型)在统一面板下不渲染,取而代之的是
  // 「同引擎视图默认 + 显式跨引擎入口 + 行浮层引擎胶囊」。选中后由
  // performAgentSwitch 登记意图，在下一条消息发送时生效。
  //
  // Fast 与 effort 同规则:面板交出来的 `fast` 是按**目标引擎**解析并过完能力门控的值
  // (行记忆 / 收藏副本 / 恢复推荐的显式关),那是用户看着点下去的配置,显式传进
  // overrides.fastMode(2026-08-17 review:留给事务按目标记忆重解析,收藏 Fast 与记忆值
  // 不同、或恢复推荐要明确关 Fast 时,界面配置与运行态分离)。**旧引擎的实时 fastMode
  // 仍然绝不进这条链路**——缺省(面板拿不到目标配置的入口)时由 performAgentSwitch 按
  // 目标重解析,两条路都不读旧引擎的值。
  // effort 同样显式传:面板行(以及收藏副本)已经按目标引擎解析好档位。
  //
  // `modelId` 在契约上**已经是目标引擎的 wire model id**(面板按
  // `capabilities[targetAgent].wireModelId` 交出来)。这里对它零加工直接进切换事务 ——
  // 任何"顺手归一化 / 加前缀"都会让 SET_MODEL 落一个目标引擎目录里不存在的 id。
  //
  // `currentAgent` = **正在跑的引擎**(不是意图目标):登记意图后选单关掉,再打开默认
  // 停在当前 Harness,方便切回;意图只体现在 composer 提示文案和下一条发送。
  const intentTargetAgent = agentSwitchIntent?.target ?? null;
  const sessionEngineFilter = useMemo(() => {
    if (!unifiedModelPanelEnabled) return undefined;
    if (!sessionId || !vendorKey || remoteHostId || !sessionAgentSwitchSupported) return undefined;
    const currentAgent = runtimeAgentKind ?? vendorKeyToAgentKind(vendorKey);
    if (!currentAgent) return undefined;
    return {
      currentAgent,
      // 跨引擎切换路由只认任务**正在跑**的引擎,不认挂着的意图目标。
      runtimeAgent: runtimeAgentKind ?? undefined,
      ...(intentTargetAgent && intentTargetAgent !== currentAgent
        ? { pendingTarget: intentTargetAgent }
        : {}),
      onCrossEngineSelect: async ({
        providerId,
        modelId,
        targetAgent,
        effort,
        fast,
        favoriteUid = null,
      }: {
        providerId: string;
        modelId: string;
        targetAgent: AgentKind;
        effort: Effort | '';
        fast?: boolean | 'ultrafast';
        favoriteUid?: string | null;
      }): Promise<boolean> => {
        // ★ 必须 await 并**透传事务的真实结果**(2026-08-17 review)。此前这里 fire-and-forget
        // 之后立即 return true —— 那个 true 只表示「确认框过了」,不表示切换登记成功。
        // 面板侧把「成功才做」的清理(恢复推荐清 override / 删除选中收藏)挂在这个提前
        // 布尔上,于是 switchSessionAgent 抛错、或 pending send 把切换挡掉时,用户的
        // override / 收藏已经被清掉,原配置无从恢复。
        //
        // 代价是面板会在事务在途期间多停留一会儿:这段时间由 ModelSelector 的
        // keepOpenForAgentSwitch 按住(它已经覆盖整个 await 期),面板本身在
        // 切换 in-flight 期间是置灰的,不会出现「面板可点却在切换中」的中间态。
        const applied = await performAgentSwitchRef.current(
          targetAgent,
          modelId,
          providerId,
          // fast 只认**面板显式给的目标值**;缺省时不传,由 performAgentSwitch 按目标
          // 重解析。旧引擎的实时 Fast(本组件同名 state)不进这条链路。
          effort || fast !== undefined
            ? {
                ...(effort ? { effort } : {}),
                ...(fast !== undefined ? { fastMode: fast } : {}),
              }
            : undefined,
        );
        // 收藏锚点只在事务**真成功**后才记(G4):确认框被取消 / 登记失败时这次选择根本没
        // 发生,记下来会让面板在一条没被采用的收藏上打勾。选普通模型行 → favoriteUid 为
        // null → 顺带把上一条锚点清掉。
        // 「真成功」自 2026-08-19 review P2 起含**完整配置一致**:登记成功但权威回声里的
        // effort / Fast 已被另一控制端改走时 applied 为 false —— 锚点不写(那份收藏副本
        // 不再是会话将要采用的配置),旧锚点因 model / 引擎已变而被派生校验自然判失效,
        // 面板不会勾住任何一条配置对不上的收藏。
        if (applied) {
          setSessionFavoriteAnchor(
            favoriteUid
              ? {
                  uid: favoriteUid,
                  wireModelId: modelId,
                  engine: agentKindToVendor(targetAgent),
                  providerId,
                }
              : null,
          );
        }
        return applied;
      },
    };
  }, [
    unifiedModelPanelEnabled,
    sessionId,
    vendorKey,
    intentTargetAgent,
    remoteHostId,
    runtimeAgentKind,
    sessionAgentSwitchSupported,
    // 锚点写入绑的是**这一份闭包里的** sessionId(见 setSessionFavoriteAnchor):它随会话
    // 变化换新引用,必须进依赖,否则事务收尾会用上一条会话的 setter 写错分槽。
    setSessionFavoriteAnchor,
  ]);

  // ── 远程 Agent · 已建任务:选另一台电脑(或本机)目录里的模型 = 把 Agent 挪过去 ──────────
  // 明确选中另一台电脑后登记意图，下一条消息发送时才交接。
  const sessionRemoteAgentOptions = useMemo<RemoteAgentSelectorOptions | undefined>(() => {
    // 本机或能力已确认的被控端任务可换电脑；SSH 不开放位置选择。协同的 Lead / Worker 任务在本机，
    // 换 Agent 位置与普通任务同一套(2026-10-16)；被控电脑上的协同任务要被控端声明
    // supportsOrcaAgentRelocation 才开放(旧版被控端会拒绝)。运行设备 Worker 同样可换(2026-11-12)，
    // 远程查看时要它所在的电脑声明 supportsOrcaRemoteWorkerAgentRelocation。
    if (!sessionId || !agentLocationAware || remoteHostId || !sessionEngineFilter ||
        sessionOrcaRole === undefined ||
        (sessionOrcaRole !== null && deviceLinkDeviceId && !hostSupportsOrcaAgentRelocation) ||
        (sessionOrcaRemoteWorker && deviceLinkDeviceId && !hostSupportsOrcaRemoteWorkerAgentRelocation)) return undefined;
    if (!remoteAgentDevices || (remoteAgentDevices.length === 0 && !effectiveAgentDeviceId)) {
      return undefined;
    }
    return {
      devices: remoteAgentDevices,
      catalogHostDeviceId,
      selectedDeviceId: effectiveAgentDeviceId,
      // 被控电脑上的任务:没在浏览其他电脑时列被控电脑自己的目录与它的镜像记忆。
      ...(deviceLinkDeviceId ? { homeDeviceId: deviceLinkDeviceId } : {}),
      ...(deviceLinkDeviceId && deviceLinkDeviceName ? { homeDeviceName: deviceLinkDeviceName } : {}),
      selfDeviceId: selfDeviceId ?? null,
      ...(taskComputerModelMemory ? { localModelMemory: taskComputerModelMemory } : {}),
      deviceModelMemory: agentDeviceModelMemoryAccessors,
      // 归组的任务在组那一项下显示与选择(provider-groups.md §10)。组的绑定记在任务所在电脑上：被控电脑上的
      // 任务经设备互联问那台(旧版本问不到按没归组处理)；挂着换位置的意图时下一条消息就不在原处了，也不按组显示。
      ...(intentAgentDeviceId === undefined
        ? { readProviderGroup: () => readSessionProviderGroup(sessionId, deviceLinkDeviceId || undefined) }
        : {}),
      onRelocate: async (selection) => {
        const recovery = makerChatStore.getSnapshot(sessionId).inputRecovery;
        const retryClientId = hostSupportsQueueHeadRetry && selection.retryQueuedSend && recovery?.kind === 'queue-head'
          ? recovery.clientId : undefined;
        if (currentSessionIdRef.current !== sessionId) return false;
        let expectedSwitchRevision: number | undefined;
        const selected = await performAgentSwitchRef.current(selection.agent, selection.modelId, selection.providerId, {
          ...(selection.effort ? { effort: selection.effort } : {}),
          fastMode: selection.fast,
          agentDeviceId: selection.agentDevice?.deviceId ?? null,
          onSwitchStaged: (revision) => { expectedSwitchRevision = revision; },
        });
        const latest = makerChatStore.getSnapshot(sessionId).inputRecovery;
        if (selected && retryClientId !== undefined && expectedSwitchRevision !== undefined && currentSessionIdRef.current === sessionId
          && latest?.kind === 'queue-head' && latest.clientId === retryClientId) {
          await makerChatStore.retryLastError(
            sessionId,
            { expectedQueueHeadClientId: retryClientId, expectedSwitchRevision },
            { ownerConfirmed: true, confirmedRecoveryClientId: retryClientId },
          );
        }
        return selected;
      },
    };
  }, [
    sessionId,
    agentLocationAware,
    deviceLinkDeviceId,
    deviceLinkDeviceName,
    selfDeviceId,
    taskComputerModelMemory,
    remoteHostId,
    sessionEngineFilter,
    sessionOrcaRole,
    sessionOrcaRemoteWorker,
    hostSupportsOrcaAgentRelocation,
    hostSupportsOrcaRemoteWorkerAgentRelocation,
    hostSupportsQueueHeadRetry,
    remoteAgentDevices,
    catalogHostDeviceId,
    effectiveAgentDeviceId,
    intentAgentDeviceId,
  ]);

  // composer pill 尾部引擎小标的取值(model-selector-unified §1.1,Chris 2026-08-12 裁决:
  // pill 不再写 harness 名字文本)。与 agentIdentity **同一口径**,不另起一套:
  //   · 已建会话:身份由 session / runtime 确认后才画;切换意图期画目标引擎;
  //     身份未加载时 resolveModelSelectorAgentIdentity 返回 undefined → 不画
  //     (绝不拿 vendorKey 的 Claude Code 回退冒充,见 runtimeAgentKind 的 prop 说明);
  //   · 草稿:没有 session 身份可言,当前引擎就是 vendorKey 本身。
  const composerAgentIdentity = resolveModelSelectorAgentIdentity(
    runtimeAgentKind ? composerSelection.current.agentKind : runtimeAgentKind,
    composerSelection.pending ? composerSelection.display.agentKind : null,
  );
  const composerEngineMarkVendor = sessionId
    ? (composerAgentIdentity?.vendorKey ?? null)
    : (vendorKey ?? null);

  /**
   * 下发给统一面板的收藏锚点:草稿用调用方(NewMakerDraftRoute)持有的那一份,会话用上面
   * 那份内存态。
   *
   * uid 只记录用户曾选过哪条收藏。面板统一核对来源、模型、引擎、深度与 Fast，
   * 完整匹配才选中收藏；旧任务与已编辑的收藏不一致时，显示实际模型行。
   */
  const effectiveSelectedFavoriteUid = sessionId
    ? (sessionFavoriteAnchor?.uid ?? null)
    : selectedFavoriteUid;

  // 会话内拿不到跨引擎切换事务(SSH 远程会话 / 被控端不支持 session-agent-switch)
  // 时,统一面板**不能**摆出其它引擎的行:useUnifiedRowActions.selectRow 只有在
  // 传了 sessionEngineFilter 时才把跨引擎行改道给切换事务,没有它时跨引擎行会被当普通选中
  // 交给单引擎链路(onProviderChange 只换 model / provider),等于把另一个引擎的模型
  // 直接塞进当前会话。与旧面板同待遇:这类会话把联合列表锁定在当前引擎(旧版本来就是
  // 单引擎列表)。
  //
  // 锁定用的必须是**已确认**的会话引擎,不能用 vendorKey 派生的 agentKind:
  // CCAgentSessionView 的 vendorKey 走 dbToMakerAgentKind(session?.agentKind),元数据到达
  // 前回退成 'cc'。身份未确认时不锁，先保留兼容列表，等 runtimeAgentKind 落地再进入
  // 统一面板的当前引擎路由。
  const sessionEngineConfirmed = !sessionId || runtimeAgentKind != null;
  const inSessionEngineLocked = Boolean(sessionId) && !sessionEngineFilter;
  const lockedSessionAgentKind =
    inSessionEngineLocked && sessionEngineConfirmed ? (runtimeAgentKind ?? agentKind) : null;
  // 新旧用户统一使用 A；仅在远端能力或任务引擎尚未确认时回落兼容列表。
  const unifiedPanelCapable =
    unifiedModelPanelEnabled && (!inSessionEngineLocked || lockedSessionAgentKind !== null);
  const unifiedPanelActive = unifiedPanelCapable;
  const effectiveUnifiedAgents = useMemo<readonly AgentKind[] | undefined>(
    () => (lockedSessionAgentKind ? [lockedSessionAgentKind] : unifiedAgents),
    [lockedSessionAgentKind, unifiedAgents],
  );

  // ── 统一模型选择器 · 新会话形态(model-selector-unified M5)────────────────────
  // 草稿里换引擎是无损的(会话还没建),所以选中一行 = 直接把它整份配置写下去。
  // 深度 / Fast 记忆按**目标引擎**槽写:草稿的生效 Fast 是从这份记忆派生的
  // (NewMakerDraftRoute.resolveDraftFast),收藏副本带来的 Fast 只有落进这里才真生效;
  // 不写就会出现「选了收藏的 Opus·Fast,pill 上却没有闪电」。
  //
  // ── id 口径(数据层把同一模型的多引擎条目合并成一行之后)────────────────────
  // 面板的行身份是**归一化 id**(`rowModelId`),而每个引擎真正能发出去的是各自的
  // **wire id**(`capabilities[engine].wireModelId`,如 cc 侧的 `chatgpt/gpt-5.6-luna`
  // 对 codex 侧的 `gpt-5.6-luna`)。`selection.modelId` 在契约上**已经是选中引擎的
  // wire id**,本函数因此对它零加工:
  //   · 写 providerModelMemory —— 键必须是 wire id(记忆表的既有消费方全按 wire id 存取,
  //     混进归一化 id 会读不回来,表现为"设过的档下次不认");
  //   · 交给草稿层 —— 它会落进 lastByVendor.model,并原样进 createSession。
  // `rowModelId` 只在需要指回"面板上那一行"时有用(收藏锚点等),**绝不能当发送 id**,
  // 所以这里只接收、不消费,也不往下游传。
  const handleUnifiedDraftSelect = useCallback(
    (selection: {
      providerId: string;
      /** 选中引擎的 **wire model id** —— 唯一可发送、可当记忆键的那个 id。 */
      modelId: string;
      effort?: Effort;
      engine: 'cc' | 'codex' | 'pi';
      fast: boolean | 'ultrafast';
      favoriteUid: string | null;
      /** 行的归一化 id(面板行身份)。草稿层不消费,更不作为发送 id。 */
      rowModelId?: string;
      resetToRecommended?: true;
      agentDevice?: UnifiedSelectionAgentDevice;
    }) => {
      if (sessionId || settingsLocked) return;
      const targetKind = vendorKeyToAgentKind(selection.engine);
      // 这一行与当前目录不在同一台电脑(远程 Agent 换落点):记忆按目标目录写 —— 落回任务所在
      // 电脑就写那份(本机预设 / 被控电脑的镜像);落到另一台电脑就写本机为那台记的那一份。
      const crossDevice =
        selection.agentDevice !== undefined &&
        (selection.agentDevice?.deviceId ?? null) !== agentDeviceId;
      const targetMemory = !crossDevice
        ? modelMemory
        : selection.agentDevice
          ? agentDeviceModelMemoryAccessors(selection.agentDevice.deviceId)
          : taskComputerModelMemory;
      if (targetKind && selection.providerId && !selection.resetToRecommended) {
        if (selection.effort) {
          targetMemory?.setEffort(
            targetKind,
            selection.providerId,
            selection.modelId,
            selection.effort,
          );
        }
        targetMemory?.setFast(targetKind, selection.providerId, selection.modelId, selection.fast);
      }
      // 乐观来源:草稿没有 SSoT 回流,pill 的来源图标靠这份本地态即时跟上。
      setSelectedProviderId(selection.providerId);
      onUnifiedDraftSelect?.({
        vendor: selection.engine,
        providerId: selection.providerId,
        modelId: selection.modelId,
        ...(selection.effort ? { effort: selection.effort } : {}),
        fast: selection.fast,
        favoriteUid: selection.favoriteUid,
        ...(selection.resetToRecommended ? { resetToRecommended: true as const } : {}),
        ...(selection.agentDevice !== undefined ? { agentDevice: selection.agentDevice } : {}),
      });
    },
    [sessionId, settingsLocked, modelMemory, taskComputerModelMemory, onUnifiedDraftSelect, agentDeviceId],
  );

  const showModelSwitchFailure = useCallback(
    (error: unknown, providerId: string | null | undefined, modelId: string) => {
      const recovery = buildModelWindowRecoveryToast({
        error,
        providerId,
        modelId,
        agent: currentModelAgentKind,
        providers,
        t,
      });
      if (recovery) {
        toast.error(recovery.message, {
          action: {
            label: recovery.actionLabel,
            onClick: () => navigate(recovery.settingsPath),
          },
        });
        return;
      }
      toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'newChat.chatInput.switchFailed' })));
    },
    [currentModelAgentKind, navigate, providers, t],
  );

  const performModelChange = useCallback(
    async (newModelId: string, expectedAgentSwitchRevision?: number) => {
      if (settingsLocked) return false;
      if (sessionId && sessionAgentSwitchSupported && !remoteHostId && runtimeAgentKind &&
          expectedAgentSwitchRevision === undefined) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId));
        return performAgentSwitch(intent?.target ?? runtimeAgentKind, newModelId,
          intent ? intent.providerId : effectiveSourceId ?? null);
      }
      const sourceSessionId = sessionId;
      const sourceRemoteDeviceId = sourceSessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sourceSessionId))
        : undefined;
      const sourceIsRemoteSession = Boolean(sourceRemoteDeviceId);
      const isSourceSessionCurrent = () =>
        isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current);
      // 容量护栏最先跑: 无法安全切换时直接 return, 不留任何副作用(effort 快照都不动)。
      let confirmedGuardContextWindow: number | undefined;
      if (sessionId && newModelId !== activeModel) {
        const proceed = await confirmModelSwitchContextGuard(
          newModelId,
          sourceRemoteDeviceId,
          effectiveSourceId,
        );
        if (!proceed || (sourceIsRemoteSession && !isSourceSessionCurrent())) return false;
        if (typeof proceed === 'number') confirmedGuardContextWindow = proceed;
      }
      // 切换意图期:此时列表展示的是目标引擎(乐观翻转),改选模型 = 更新意图,
      // 绝不能走普通 SET_MODEL 链路(main 会清意图、renderer 乐观态失配)。
      // flat 路径无来源信息,交默认路由(null)。
      // 带 host CAS token = 同引擎 no-op 的第二段收尾。此时 clear push 可能尚未回流，
      // store 里仍是发起前的旧跨引擎意图；不能把它误当成一次新的意图编辑重新登记。
      if (
        sessionId &&
        expectedAgentSwitchRevision === undefined &&
        builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))
      ) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))!;
        // ★ await 并**透传真实结果**(Chris 2026-08-19):此前是 fire-and-forget + `return`,
        // 返回 undefined 被上游读成「已应用」——意图期内改选模型时,登记失败 / 被超车的
        // 那一路会被当成成功,后续持久化照跑,而会话上的意图其实一个字没变。
        return await performAgentSwitch(intent.target, newModelId, null, {
          ...(intent.effort ? { effort: intent.effort as Effort } : {}),
        });
      }
      let rollbackModelAfterPersistFailure: { model: string; seq: number } | null = null;
      const committedActiveEffort =
        sessionId && !sourceRemoteDeviceId
          ? (effortChangeCoordinatorRef.current.getCommittedEffort(sessionId) ?? activeEffort)
          : activeEffort;
      // 切换前先快照旧模型的当前 effort, 这样 user 切回来时能拿回原选择。
      // 本地 lane 读取上一条已提交值，不依赖 React props 是否已经 rerender。
      if (activeModel && activeModel !== newModelId) {
        setRememberedEffort(activeModel, committedActiveEffort);
      }

      // model-only 不改变当前生效来源；effort 能力也必须按该来源精确解析，避免同 id 的
      // 内置模型档位穿进 BYOM。恢复优先级:模型预设 > 旧 per-model 记忆 > 沿用当前 > 模型默认。
      const { efforts, defaultEffort } = resolveModelEfforts(newModelId, effectiveSourceId);
      const providerEffort =
        modelMemory && currentModelAgentKind && effectiveSourceId
          ? modelMemory.getEffort(currentModelAgentKind, effectiveSourceId, newModelId)
          : undefined;
      const newEffort = resolveRequestedEffort({
        efforts,
        defaultEffort,
        activeEffort: committedActiveEffort,
        providerEffort,
        rememberedEffort: getRememberedEffort(newModelId),
      });
      const restoredFast = resolveFast(newModelId, effectiveSourceId);
      const { effort: atomicEffort, fastMode: atomicFast } = composeAtomicModelSelection({
        efforts,
        effort: newEffort,
        fastSupported: modelFastSupported(newModelId, effectiveSourceId),
        requestedFast: restoredFast,
      });
      // Pi 切模后不重置 thinking level：把目标模型（同来源）的思考开关意图一起放进
      // 选择快照，让被控端/本机 runtime 在切换成功后收敛档位，避免上一个模型的 off
      // 残留到新模型（模型只能把推理写进正文）。缺记忆时按 UI 默认（开）处理；
      // 来源/引擎未知时不猜（不传该字段）。旧被控端会忽略这个额外字段。
      const nextThinking = resolveModelThinkingIntent({
        kind: currentModelAgentKind,
        providerId: effectiveSourceId,
        modelId: newModelId,
        memory: modelMemory,
        deviceLinkDeviceId,
      });
      try {
        if (sessionId) {
          // 切模型时 fast 恢复该 (供应商, 模型) 的记忆值(对齐 effort);模型不支持 → false。
          // 已创建会话会在成功切换后同步 New Maker 草稿默认,使下一次新建聊天复用本次选择。
          if (sourceRemoteDeviceId) {
            // device-link 远程会话:控制端纯镜像。把 model/effort/fast 作为一个选择快照交给
            // 被控端 SET_MODEL；host 会在同一 session 锁内完成 runtime + DB 后才回 ack，避免
            // close/wake 的 queue drain 在独立 SET_EFFORT/SET_FAST 之前抢锁。
            // 乐观显示目标 (model, effort) + 置灰 selector,等被控端 echo 回流;失败回滚。
            // 目录「未知」（provider:list 未回流 / 旧被控端 / 镜像缺该 agent）≠「固定档」：
            // 占位解析此时给的是 'low'，只能用于 UI。乐观显示与草稿记忆改用会话当前档，
            // 不再把「未知」显示成「低」；但**不**把它当显式档发给被控端 —— 被控端对显式档
            // 按目标目录硬校验（resolveSessionRuntimeAxes → effort-unavailable，整个切模
            // 失败），当前档不在目标目录里时会更糟。快照仍用 resolveRequestedEffort 的结果，
            // 由被控端自己收敛（真固定档目标收敛为 null 轴）。
            const remoteSwitchEffort = resolveRemoteSwitchEffort({
              efforts,
              requested: newEffort,
              currentEffort: committedActiveEffort,
            });
            setPendingRemoteSwitch({
              model: newModelId,
              effort: remoteSwitchEffort,
              providerId: selectedProviderId,
              fastMode: atomicFast,
              directModelPick: true,
            });
            setRemoteSwitchInFlight(true);
            // 被控端可能返回 { deferred }(会话在跑,凭证切换登记为 pending、turn 结束生效);
            // 老被控端返回 undefined = 立即生效。deferred 时给控制端同款提示,消除"切没切成"疑惑。
            let remoteDeferred = false;
            const remoteMaker = makerApiForDevice(sourceRemoteDeviceId);
            let fastPersisted = true;
            const useAtomicSelection =
              expectedAgentSwitchRevision !== undefined || remoteAtomicModelSelectionSupported;
            try {
              const remoteSetModelResult = await remoteMaker.setModel(
                sessionId,
                newModelId,
                selectedProviderId,
                expectedAgentSwitchRevision,
                useAtomicSelection
                  ? ({
                      effort: atomicEffort,
                      fastMode: atomicFast,
                      ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
                    } as { effort: string | null; fastMode: boolean | 'ultrafast'; thinking?: boolean })
                  : undefined,
              );
              if (remoteSetModelResult?.superseded) {
                if (isSourceSessionCurrent()) setPendingRemoteSwitch(null);
                return false;
              }
              remoteDeferred = remoteSetModelResult?.deferred === true;
              if (!useAtomicSelection) {
                // 旧被控端走独立 SET_EFFORT：目录未知时 newEffort 是占位 'low'，发给被控端
                // 会把真实档位污染成 low。无信息就不猜，保留被控端现值。
                if (efforts.length > 0) await remoteMaker.setEffort(sessionId, newEffort);
                fastPersisted = await persistFastModeChange(restoredFast, {
                  silent: true,
                  remoteDeviceId: sourceRemoteDeviceId,
                });
              }
            } catch (err) {
              if (isSourceSessionCurrent()) {
                setPendingRemoteSwitch(null);
                toast.error(
                  t(
                    mapIpcErrorToI18nKey(err, { fallback: 'newChat.chatInput.remoteSwitchFailed' }),
                  ),
                );
              }
              return false;
            } finally {
              // 被控端 ack(成功)/ 失败 return 都解除禁用,不等 mirror 三元回流。
              if (isSourceSessionCurrent()) setRemoteSwitchInFlight(false);
            }
            syncSessionDraftModelPrefs(
              newModelId,
              { effort: remoteSwitchEffort, fast: fastPersisted ? restoredFast : fastMode },
              { remoteDeviceId: sourceRemoteDeviceId, markModelChoice: true },
            );
            if (remoteDeferred && isSourceSessionCurrent()) {
              toast.success(t('newChat.chatInput.credentialSwitchDeferred'), { duration: 4000 });
            }
          } else {
            // 本地 model-only 切换也可能跨 Codex credential family；先让 main 的
            // busy gate 接受，再写 DB/UI。deferred = 会话自己在跑,main 已登记 pending、
            // turn 结束自动生效(不再拒绝丢弃选择);此时跳过 runtime setEffort/setFastMode
            // —— 会话 turn 结束会被关闭重建,DB 值届时生效,别去动还在跑的旧 turn。
            const switchSeqBySession = localRuntimeSwitchSeqBySessionRef.current;
            const rollbackSeq = (switchSeqBySession.get(sessionId) ?? 0) + 1;
            switchSeqBySession.set(sessionId, rollbackSeq);
            rollbackModelAfterPersistFailure = { model: activeModel, seq: rollbackSeq };
            const { accepted, result: setModelResult } =
              await setModelWithFinalWindowConfirmation(
                newModelId,
                effectiveSourceId,
                (confirmedFinalWindow) => {
                  const confirmedContextWindow =
                    confirmedFinalWindow ?? confirmedGuardContextWindow;
                  return window.electronAPI.maker.setModel(
                    sessionId,
                    newModelId,
                    undefined,
                    expectedAgentSwitchRevision,
                    {
                      effort: atomicEffort,
                      fastMode: atomicFast,
                      ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
                      ...(confirmedContextWindow ? { confirmedContextWindow } : {}),
                    } as {
                      effort: string | null;
                      fastMode: boolean | 'ultrafast';
                      thinking?: boolean;
                      confirmedContextWindow?: number;
                    },
                  );
                },
              );
            if (!accepted) {
              rollbackModelAfterPersistFailure = null;
              return false;
            }
            if (setModelResult?.superseded) {
              rollbackModelAfterPersistFailure = null;
              return false;
            }
            const deferredUntilTurnEnd = setModelResult?.deferred === true;
            rollbackModelAfterPersistFailure = null;
            const effortCoordinator = effortChangeCoordinatorRef.current;
            effortCoordinator.setCommittedEffort(sessionId, newEffort);
            if (deferredUntilTurnEnd) {
              effortCoordinator.suppressRuntimeEffort(sessionId);
              // 默认 success 1200ms 读不完这句;拉长到 4s。
              toast.success(t('newChat.chatInput.credentialSwitchDeferred'), { duration: 4000 });
            }
            syncSessionDraftModelPrefs(
              newModelId,
              { effort: newEffort, fast: restoredFast },
              {
                markModelChoice: true,
              },
            );
            if (currentModelAgentKind && effectiveSourceId) {
              modelMemory?.setFast(
                currentModelAgentKind,
                effectiveSourceId,
                newModelId,
                restoredFast,
              );
            }
            // fast live 同步:host 已原子落 DB/runtime,这里只更新驱动 chip ⚡ 的 renderer 快照。
            // 目标模型支持 fast 时把恢复值推进快照,否则切到
            // 「该来源记过 fast=on」的模型 chip 读不到、⚡ 掉档(本次修的 bug)。不支持 fast 的模型不在
            // 此动 —— 交给下方 onModelDidChange → handleModelDidChange 的关闭路径(保留「模型不支持已关闭
            // Fast」toast)。deferred 时由 sessions:patched 回流，避免提前改当前 turn 的展示。
            if (!deferredUntilTurnEnd && modelFastSupported(newModelId, effectiveSourceId)) {
              makerChatStore.mirrorSessionFields(sessionId, { fastMode: restoredFast });
            }
          }
          // SSoT: server persisted → ask parent to refresh `session` so the
          // new `initialModel` / `initialEffort` flow back as props next render.
          // (The previous `setLocalModel/setLocalEffort` here created a parallel
          // state track that lagged the props track — see model-selector-xhigh-ui-stale.)
          onModelDidChange?.(newModelId);
          onEffortDidChange?.(newEffort, sessionId, sourceRemoteDeviceId);
          // 记进当前来源的槽:切回该来源时恢复这次选的 (model, effort)。
          rememberProviderChoice(newModelId, newEffort);
          return;
        }

        // 草稿态:全本地生效。onModelDidChange/onEffortDidChange → 父级 patchVendorPrefs 落
        // lastByVendor(localStorage,按 agent 分槽);全局模型预设走 rememberProviderChoice。
        // 不再写服务端默认偏好——离线 / 登录态失效时草稿选择必须照常工作。
        onModelDidChange?.(newModelId);
        onEffortDidChange?.(newEffort);
        rememberProviderChoice(newModelId, newEffort);
      } catch (err) {
        if (
          rollbackModelAfterPersistFailure &&
          sessionId &&
          rollbackModelAfterPersistFailure.seq ===
            localRuntimeSwitchSeqBySessionRef.current.get(sessionId) &&
          !getSessionDeviceId(sessionId)
        ) {
          // 失败回滚同样要带旧模型的思考意图：否则回滚这次不下发档位，Pi 会停在
          // 失败那次收敛后的档位（可能是 off），与 UI 显示的旧模型选择不一致。
          const rollbackThinking = resolveModelThinkingIntent({
            kind: currentModelAgentKind,
            providerId: effectiveSourceId,
            modelId: rollbackModelAfterPersistFailure.model,
            memory: modelMemory,
            deviceLinkDeviceId,
          });
          await window.electronAPI.maker
            .setModel(sessionId, rollbackModelAfterPersistFailure.model, undefined, undefined, {
              effort: activeEffort,
              fastMode,
              ...(rollbackThinking !== undefined ? { thinking: rollbackThinking } : {}),
            })
            .catch((rollbackErr) => {
              log.warn('model change rollback failed:', rollbackErr);
            });
        }
        log.warn('model change failed:', err);
        showModelSwitchFailure(err, effectiveSourceId, newModelId);
        return false;
      }
    },
    [
      activeModel,
      activeEffort,
      sessionId,
      deviceLinkDeviceId,
      selectedProviderId,
      onModelDidChange,
      onEffortDidChange,
      handleFastModeChange,
      persistFastModeChange,
      t,
      getRememberedEffort,
      setRememberedEffort,
      rememberProviderChoice,
      resolveModelEfforts,
      resolveFast,
      currentModelAgentKind,
      effectiveSourceId,
      modelMemory,
      modelFastSupported,
      syncSessionDraftModelPrefs,
      fastMode,
      confirmModelSwitchContextGuard,
      setModelWithFinalWindowConfirmation,
      performAgentSwitch,
      remoteAtomicModelSelectionSupported,
      showModelSwitchFailure,
      settingsLocked,
      sessionAgentSwitchSupported,
      remoteHostId,
      runtimeAgentKind,
    ],
  );

  const handleModelChange = useCallback(
    (newModelId: string, expectedAgentSwitchRevision?: number): Promise<void | boolean> => {
      const remoteDeviceId = sessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sessionId))
        : undefined;
      if (sessionId && !remoteDeviceId) {
        return effortChangeCoordinatorRef.current.enqueue(sessionId, () =>
          performModelChange(newModelId, expectedAgentSwitchRevision),
        );
      }
      return performModelChange(newModelId, expectedAgentSwitchRevision);
    },
    [deviceLinkDeviceId, performModelChange, sessionId],
  );

  /**
   * 返回值 = **这次深度写入真的落下去了没有**(2026-08-17 review 第三轮 G2,口径同
   * handleFastModeChange)。统一面板的「先应用、后清存储」入口按它决定要不要收尾。
   */
  const handleEffortChange = useCallback(
    async (newEffort: Effort, options?: EffortChangeOptions): Promise<boolean> => {
      if (settingsLocked) return false;
      // 切换意图期:effort 改动 = 更新意图(重登记),不走普通 setEffort 链路。
      if (sessionId && builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))!;
        // await 而非 fire-and-forget:意图重登记成功与否就是这次深度写入的结果。
        return (
          (await performAgentSwitch(intent.target, intent.model, intent.providerId, {
            effort: newEffort,
            fastMode: intent.fastMode,
            axesOnly: true,
          })) !== false
        );
      }
      // 自定义智能路由持续托管中，或任意待用智能路由切换尚未落地（pendingSwitch）时调思考强度：
      // 只更新当前任务/待用路由，绝不覆盖旧运行模型的全局草稿默认记忆与当前会话 effort（2026-12-02 用户裁决）。
      const isPendingManagedRoute = modelGroups?.managedMeta?.pendingSwitch === true;
      const persistGlobalModelEffort = !(modelGroups?.managedMeta && (!modelGroups.managedMeta.isSourceRoute || isPendingManagedRoute));
      // 用户在当前模型上显式选了 effort → 记下来, 切走再切回来时能恢复
      if (activeModel && persistGlobalModelEffort) {
        setRememberedEffort(activeModel, newEffort);
      }
      try {
        if (sessionId) {
          const remoteDeviceId = deviceLinkDeviceId ?? getSessionDeviceId(sessionId);
          if (remoteDeviceId) {
            // 控制端纯镜像:**await** 运行时隧道 setEffort,被控端持久化后广播回流更新分片。
            // New-K:await 而非 fire-and-forget —— 失败时被控端没真改,不能照报成功、污染默认偏好;
            // toast 提示并 return,不跑下方 onEffortDidChange 成功收尾。
            // 乐观显示目标 effort,等被控端 echo 回流;失败回滚。统一面板发起时不置灰 selector:
            // 面板同一时刻只提交一笔,调档期间的后续点击由面板排队。平铺选择器 / 快捷键等其它
            // 入口没有这层串行,仍在隧道 await 期间置灰,防止多笔远程写入交错。
            const lockSelector = options?.serializedByPanel !== true;
            const optimisticSwitch = isPendingManagedRoute
              ? null
              : {
                  model: activeModel,
                  effort: newEffort,
                  providerId: selectedProviderId,
                  fastMode: fastMode ?? false,
                };
            if (optimisticSwitch) setPendingRemoteSwitch(optimisticSwitch);
            if (lockSelector) setRemoteSwitchInFlight(true);
            try {
              await makerApiForDevice(remoteDeviceId).setEffort(sessionId, newEffort, { taskChoice: true });
            } catch (err) {
              if (isSessionScopeCurrent(sessionId, currentSessionIdRef.current)) {
                // 之后又调过档时,乐观显示已是那一笔的目标,不能被这笔的失败撤掉。
                if (optimisticSwitch) {
                  setPendingRemoteSwitch((current) => (current === optimisticSwitch ? null : current));
                }
                toast.error(
                  t(
                    mapIpcErrorToI18nKey(err, { fallback: 'newChat.chatInput.remoteSwitchFailed' }),
                  ),
                );
              }
              return false;
            } finally {
              if (lockSelector && isSessionScopeCurrent(sessionId, currentSessionIdRef.current))
                setRemoteSwitchInFlight(false);
            }
            if (activeModel && persistGlobalModelEffort) {
              syncSessionDraftModelPrefs(
                activeModel,
                { effort: newEffort, fast: fastMode },
                { remoteDeviceId },
              );
            }
          } else {
            // 同一会话共用 commit lane；Main 在 route lock 内决定合入暂存选择或
            // 提交当前路由。Renderer 不提前把目标档位写到旧模型的 DB 行上。
            await enqueueEffortChange(effortChangeCoordinatorRef.current, sessionId, newEffort, {
              persist: (targetSessionId, effort) =>
                window.electronAPI.maker.setEffort(targetSessionId, effort, { taskChoice: true }),
              onCommitted: (targetSessionId, effort) => {
                if (activeModel && persistGlobalModelEffort)
                  syncSessionDraftModelPrefs(activeModel, { effort, fast: fastMode });
                // 待用路由调档时 Main 只更新 deferredRoute 并广播投影，不改旧运行会话的 effort，
                // 不可调用 onEffortDidChange 把新档位写到旧运行模型上。
                if (!isPendingManagedRoute) onEffortDidChange?.(effort, targetSessionId);
                // 记进当前来源的槽:effort 与 model 同维度记忆。
                if (activeModel && persistGlobalModelEffort) rememberProviderChoice(activeModel, effort);
              },
            });
            return true;
          }
          // 远程会话由被控端 patch 回流；把稳定 device scope 一并传给父级，避免 relay
          // origin 短暂缺失时被误当成本地 session patch。
          if (!isPendingManagedRoute) onEffortDidChange?.(newEffort, sessionId, remoteDeviceId);
          if (activeModel && persistGlobalModelEffort) rememberProviderChoice(activeModel, newEffort);
          return true;
        }

        // 草稿态:全本地生效(同 handleModelChange 草稿分支)。onEffortDidChange → 父级
        // patchVendorPrefs 落 lastByVendor;全局模型预设走 rememberProviderChoice。
        // 不再写服务端默认偏好——此前 await 服务端成功才刷 UI,token 失效时表现为"档位点不动"。
        onEffortDidChange?.(newEffort);
        if (activeModel && persistGlobalModelEffort) rememberProviderChoice(activeModel, newEffort);
        return true;
      } catch (err) {
        log.warn('effort change failed:', err);
        return false;
      }
    },
    [
      activeModel,
      sessionId,
      deviceLinkDeviceId,
      selectedProviderId,
      onEffortDidChange,
      setRememberedEffort,
      t,
      rememberProviderChoice,
      syncSessionDraftModelPrefs,
      fastMode,
      performAgentSwitch,
      settingsLocked,
      modelGroups?.managedMeta,
    ],
  );

  useEffect(() => {
    const gesture = createWorkLouderCodexVoiceGesture({
      longPressMs: VOICE_INPUT_LONG_PRESS_MS,
      getState: () => voiceInputStateRef.current,
      start: () => {
        void handleVoiceInputStartRef.current();
      },
      stop: () => voiceInputStopRef.current(),
    });
    workLouderVoiceGestureRef.current = gesture;
    return () => {
      gesture.dispose();
      if (workLouderVoiceGestureRef.current === gesture) {
        workLouderVoiceGestureRef.current = null;
      }
    };
  }, []);

  const cyclePermissionShortcut = useAppShortcutDisplay('cycle-permission-mode');
  const openModelPickerShortcut = useAppShortcutDisplay('open-model-picker');
  const [shortcutModelPickerToggleRequest, setShortcutModelPickerToggleRequest] = useState(0);
  useEffect(() => {
    if (!ownsHardwareComposerActions || hideRuntimeControls) return;
    return subscribeDesktopShortcutCommand((command) => {
      if (command.type !== 'open-model-picker') return false;
      setShortcutModelPickerToggleRequest((n) => n + 1);
      return true;
    });
  }, [ownsHardwareComposerActions, hideRuntimeControls]);

  useEffect(() => {
    if (!ownsHardwareComposerActions) {
      workLouderVoiceGestureRef.current?.cancelHeldPress();
    }
    return subscribeWorkLouderCodexAction((action) => {
      if (action.type === 'voice' && !ownsHardwareComposerActions) {
        workLouderVoiceGestureRef.current?.cancelHeldPress();
        return false;
      }
      if (!ownsHardwareComposerActions) return false;
      // 预览遮住正文时,硬件动作与键盘一样先撤掉预览、不作用于看不见的正文。语音会锁定
      // 输入框并随之收起预览,照常放行。
      if (action.type !== 'voice' && promptPreviewInputGuardRef.current()) return true;
      if (action.type === 'skill') {
        if (!editor || editor.isDestroyed || composerMutationLocked) return false;
        editor.chain().focus().insertContent(`$${action.name} `).run();
        return true;
      }
      if (action.type === 'composer-text') {
        if (!editor || editor.isDestroyed || composerMutationLocked) return false;
        editor.chain().focus().insertContent(action.text).run();
        return true;
      }
      if (action.type === 'voice') {
        // One path for the key: the gesture already covers tap-to-start,
        // tap-again-to-stop, and hold-to-talk, matching Cindy's microphone.
        workLouderVoiceGestureRef.current?.handle({ phase: action.phase });
        return true;
      }
      if (action.type !== 'command') return false;
      switch (action.commandId) {
        case 'composer.submit':
          void handleDefaultSend();
          return true;
        case 'composer.toggleFastMode':
          void handleFastModeChange(!composerSelection.display.fastMode);
          return true;
        case 'composer.togglePlanMode':
          if (!planModeEntry) return false;
          planModeEntry.onToggle(!planModeEntry.enabled);
          return true;
        case 'composer.focus':
          editor?.commands.focus('end');
          return true;
        case 'composer.addFiles':
        case 'composer.addPhotos':
          suggestionFileInputRef.current?.click();
          return true;
        case 'composer.increaseReasoningEffort':
        case 'composer.decreaseReasoningEffort': {
          const { efforts } = resolveModelEfforts(activeModel, effectiveSourceId);
          if (efforts.length === 0) return false;
          const currentIndex = Math.max(0, efforts.indexOf(activeEffort));
          const delta = action.commandId === 'composer.increaseReasoningEffort' ? 1 : -1;
          const next = efforts[Math.max(0, Math.min(efforts.length - 1, currentIndex + delta))];
          if (!next || next === activeEffort) return true;
          void handleEffortChange(next);
          return true;
        }
        default:
          return false;
      }
    });
  }, [
    activeEffort,
    activeModel,
    composerMutationLocked,
    editor,
    ownsHardwareComposerActions,
    effectiveSourceId,
    composerSelection.display.fastMode,
    handleDefaultSend,
    handleEffortChange,
    handleFastModeChange,
    handleVoiceInputPlainStop,
    handleVoiceInputStart,
    planModeEntry,
    resolveModelEfforts,
    voiceInput.isBusy,
    voiceInput.isListening,
  ]);

  // per-session 来源切换。镜像 model 持久化路径(handleModelChange 里的
  // `sessionService.update({ model }) + maker.setModel`):
  //   - maker.setModel(sessionId, activeModel, providerId):第 3 参把显式来源记进
  //     host 的 session-provider-store,即时改变本会话路由(支持会话中途切换);
  //   - sessionService.update({ providerId }):落盘 sessions.provider_id,跨重启可恢复。
  // 乐观更新本地 selectedProviderId(无 SSoT 回流前的即时反馈)。null = 清除显式选择。
  // 切来源时为目标模型决定 effort —— 与 handleModelChange 同套 resolveEffort 策略(共用纯函数)。
  // providerId = 目标来源:用来校验 capability / 兼容读取旧来源槽;新值按 (agent,model) 全局共享。
  // 优先级:preferred(resolveSourceSwitch 带回的 hint)> (agent,model) 全局预设 >
  // per-model 记忆 > 沿用当前 > 模型默认。effort 档走 catalog(含自定义供应商模型)。
  const resolveSwitchEffort = useCallback(
    (targetModelId: string, providerId: string | null, preferred?: Effort): Effort => {
      const { efforts, defaultEffort } = resolveModelEfforts(targetModelId, providerId);
      const providerEffort =
        modelMemory && currentModelAgentKind && providerId
          ? modelMemory.getEffort(currentModelAgentKind, providerId, targetModelId)
          : undefined;
      const committedActiveEffort =
        sessionId && !deviceLinkDeviceId && !getSessionDeviceId(sessionId)
          ? (effortChangeCoordinatorRef.current.getCommittedEffort(sessionId) ?? activeEffort)
          : activeEffort;
      return resolveEffort({
        efforts,
        defaultEffort,
        activeEffort: committedActiveEffort,
        preferred,
        providerEffort,
        rememberedEffort: getRememberedEffort(targetModelId),
      });
    },
    [
      resolveModelEfforts,
      currentModelAgentKind,
      modelMemory,
      getRememberedEffort,
      activeEffort,
      sessionId,
      deviceLinkDeviceId,
    ],
  );

  const performProviderChange = useCallback(
    async (
      newProviderId: string | null,
      reconciledModelId?: string,
      reconciledEffort?: Effort,
      expectedAgentSwitchRevision?: number,
      reconciledFast?: boolean | 'ultrafast',
    ) => {
      if (settingsLocked) return false;
      if (sessionId && sessionAgentSwitchSupported && !remoteHostId && runtimeAgentKind &&
          expectedAgentSwitchRevision === undefined) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId));
        return performAgentSwitch(intent?.target ?? runtimeAgentKind,
          reconciledModelId ?? intent?.model ?? activeModel, newProviderId, {
            effort: reconciledEffort,
            fastMode: reconciledFast,
          });
      }
      const sourceSessionId = sessionId;
      const sourceRemoteDeviceId = sourceSessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sourceSessionId))
        : undefined;
      const sourceIsRemoteSession = Boolean(sourceRemoteDeviceId);
      const isSourceSessionCurrent = () =>
        isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current);
      // 容量护栏(与 handleModelChange 同款): 切来源若连带换到更小窗口的模型
      // (典型: 官方 Claude 1M → 折扣 GPT 272K, 在选择器里是跨分组点击、走本路径而非
      // handleModelChange —— 2026-07-06 实测踩中), 同样要先过上下文容量确认。
      // route 的任一维度变化都按目标来源窗口评估；同 model id 跨来源也可能是 1M → 200K。
      // 放在函数最前: 本地分支此前无任何乐观状态写入, 用户取消 = 零副作用直接 return。
      let confirmedGuardContextWindow: number | undefined;
      if (
        sessionId &&
        reconciledModelId &&
        (reconciledModelId !== activeModel || newProviderId !== effectiveSourceId)
      ) {
        const proceed = await confirmModelSwitchContextGuard(
          reconciledModelId,
          sourceRemoteDeviceId,
          newProviderId,
        );
        if (!proceed || (sourceIsRemoteSession && !isSourceSessionCurrent())) return false;
        if (typeof proceed === 'number') confirmedGuardContextWindow = proceed;
      }
      // 切换意图期:列表展示的是目标引擎(乐观翻转),(来源,模型) 改选 = 更新意图,
      // 不走普通 set-model 链路(main 会清意图、renderer 乐观态失配)。
      // 同 performModelChange：因果 token 存在时必须直达 SET_MODEL，绕过尚未回流
      // 的旧 intent 镜像；最终是否仍新鲜由 host 在 session 锁内用 revision 裁决。
      if (
        sessionId &&
        expectedAgentSwitchRevision === undefined &&
        builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))
      ) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))!;
        // 同 performModelChange:await 并透传真实结果,别把「意图重登记失败」当成已应用
        // (Chris 2026-08-19)。
        const nextEffort = resolveIntentReselectEffort(reconciledEffort, intent.effort);
        return await performAgentSwitch(
          intent.target,
          reconciledModelId ?? intent.model,
          newProviderId,
          {
            ...(nextEffort ? { effort: nextEffort as Effort } : {}),
            ...(reconciledFast !== undefined ? { fastMode: reconciledFast } : {}),
          },
        );
      }
      let rollbackProviderAfterPersistFailure: {
        model: string;
        providerId: string | null;
        seq: number;
      } | null = null;
      const applyProviderSelection = () => {
        if (!isSourceSessionCurrent()) return;
        setSelectedProviderId(newProviderId);
        onProviderDidChange?.(newProviderId);
      };
      const isRemoteSession = sourceIsRemoteSession;
      if (!sessionId || isRemoteSession) {
        // 草稿 / 远程镜像可以先给即时反馈；本地 live session 必须等 main 接受切换后再回写，
        // 避免 busy fail-closed 时 UI/DB 提前显示“已切换”。
        applyProviderSelection();
      }
      // device-link 远程会话:经隧道把 (目标 model, effort, providerId) 应用到被控端 —— await + 失败 toast。
      // 不写控制端 mirror DB、不写本机 provider 记忆:被控端 set-model handler 落 setSessionProvider +
      // persistRemoteSetting 写 provider_id,经 sessions:patched 回流到 mirror,selectedProviderId 随
      // initialProviderId 同步收敛(顶部 setSelectedProviderId 已给即时乐观反馈)。
      // 草稿(无 sessionId)的远程选择已由上方 onProviderDidChange 记进 draft prefs(P2 create 时透传)。
      if (sessionId && sourceRemoteDeviceId) {
        const targetModel =
          reconciledModelId && reconciledModelId !== activeModel ? reconciledModelId : activeModel;
        // effort/fast 从**被控端全局模型预设**恢复;该远程会话当前正在使用的模型仍由 live
        // session 状态保护,只有切到目标 (来源, 模型) 时才应用这个预设。
        // resolveSwitchEffort / resolveFast 内部已按目标模型支持的档位校验、不支持 fast 的模型恒 false。
        const targetEffort = resolveSwitchEffort(targetModel, newProviderId, reconciledEffort);
        const { effort: remoteAtomicEffort, fastMode: restoredFast } = composeAtomicModelSelection({
          efforts: resolveModelEfforts(targetModel, newProviderId).efforts,
          effort: targetEffort,
          fastSupported: modelFastSupported(targetModel, newProviderId),
          requestedFast:
            reconciledFast !== undefined
              ? reconciledFast
              : resolveFast(targetModel, newProviderId),
        });
        const targetThinking = resolveModelThinkingIntent({
          kind: currentModelAgentKind,
          providerId: newProviderId,
          modelId: targetModel,
          memory: modelMemory,
          deviceLinkDeviceId,
        });
        // 乐观显示目标 (model, effort, provider) + 置灰 selector,等被控端 echo 回流;失败回滚 provider/快照。
        setPendingRemoteSwitch({
          model: targetModel,
          effort: targetEffort,
          providerId: newProviderId,
          fastMode: restoredFast,
          directModelPick: true,
        });
        setRemoteSwitchInFlight(true);
        // deferred 语义同 handleModelChange 远程分支(被控端会话在跑 → pending、turn 结束生效)。
        let remoteDeferred = false;
        const remoteMaker = makerApiForDevice(sourceRemoteDeviceId);
        let fastPersisted = true;
        const useAtomicSelection =
          expectedAgentSwitchRevision !== undefined || remoteAtomicModelSelectionSupported;
        try {
          const remoteSetModelResult = await remoteMaker.setModel(
            sessionId,
            targetModel,
            newProviderId,
            expectedAgentSwitchRevision,
            useAtomicSelection
              ? ({
                  effort: remoteAtomicEffort,
                  fastMode: restoredFast,
                  ...(targetThinking !== undefined ? { thinking: targetThinking } : {}),
                } as { effort: string | null; fastMode: boolean | 'ultrafast'; thinking?: boolean })
              : undefined,
          );
          if (remoteSetModelResult?.superseded) {
            if (isSourceSessionCurrent()) {
              setPendingRemoteSwitch(null);
              setSelectedProviderId(initialProviderId ?? null);
            }
            return false;
          }
          remoteDeferred = remoteSetModelResult?.deferred === true;
          if (!useAtomicSelection) {
            await remoteMaker.setEffort(sessionId, targetEffort);
            fastPersisted = await persistFastModeChange(restoredFast, {
              silent: true,
              remoteDeviceId: sourceRemoteDeviceId,
            });
          }
        } catch (err) {
          if (isSourceSessionCurrent()) {
            setPendingRemoteSwitch(null);
            setSelectedProviderId(initialProviderId ?? null);
            toast.error(
              t(mapIpcErrorToI18nKey(err, { fallback: 'newChat.chatInput.remoteSwitchFailed' })),
            );
          }
          return false;
        } finally {
          if (isSourceSessionCurrent()) setRemoteSwitchInFlight(false);
        }
        syncSessionDraftModelPrefs(
          targetModel,
          { effort: targetEffort, fast: fastPersisted ? restoredFast : fastMode },
          {
            activeProviderId: newProviderId,
            memoryProviderId: newProviderId,
            remoteDeviceId: sourceRemoteDeviceId,
            markModelChoice: true,
          },
        );
        onModelDidChange?.(targetModel);
        onEffortDidChange?.(targetEffort, sessionId, sourceRemoteDeviceId);
        if (remoteDeferred && isSourceSessionCurrent()) {
          toast.success(t('newChat.chatInput.credentialSwitchDeferred'), { duration: 4000 });
        }
        return;
      }

      // 把这次切换后落定的 (model, effort) 记进新来源的槽,供下次切回时恢复。
      const kind = currentModelAgentKind;
      const remember = (modelId: string, eff: Effort) => {
        if (kind && newProviderId && modelId)
          modelMemory?.setEffort(kind, newProviderId, modelId, eff);
      };
      // 应用「目标 model + effort」:会话态落盘 sessions.{model,effort,providerId} + 即时切运行时路由;
      // 草稿态(无 sessionId)providerId 本就不持久化,只通知父级刷新 SSoT(草稿 vendor prefs)。
      // 两态都写本地记忆(lastByVendor 经父级回调 + 全局模型预设),无服务端偏好写入。
      const applyModelAndEffort = async (modelId: string, eff: Effort) => {
        if (sessionId) {
          // 切来源+模型:面板显式交出来的 Fast 优先(收藏副本 / 行上三元组),否则恢复记忆。
          // 不支持 → false。无档模型的 effort 占位 'low' 不能写进原子 payload。
          const requestedFast =
            reconciledFast !== undefined
              ? reconciledFast
              : resolveFast(modelId, newProviderId);
          const { effort: atomicEffort, fastMode: restoredFast } = composeAtomicModelSelection({
            efforts: resolveModelEfforts(modelId, newProviderId).efforts,
            effort: eff,
            fastSupported: modelFastSupported(modelId, newProviderId),
            requestedFast,
          });
          const targetThinking = resolveModelThinkingIntent({
            kind: currentModelAgentKind,
            providerId: newProviderId,
            modelId,
            memory: modelMemory,
            deviceLinkDeviceId,
          });
          const switchSeqBySession = localRuntimeSwitchSeqBySessionRef.current;
          const rollbackSeq = (switchSeqBySession.get(sessionId) ?? 0) + 1;
          switchSeqBySession.set(sessionId, rollbackSeq);
          rollbackProviderAfterPersistFailure = {
            model: activeModel,
            providerId: selectedProviderId ?? null,
            seq: rollbackSeq,
          };
          // deferred = 会话自己在跑,main 已登记 pending、turn 结束自动生效(选择不丢);
          // DB 照常落盘(重启也生效),但跳过 runtime setEffort/setFastMode —— 会话
          // turn 结束会被关闭重建,别去动还在跑的旧 turn。
          const { accepted, result: setModelResult } =
            await setModelWithFinalWindowConfirmation(
              modelId,
              newProviderId,
              (confirmedFinalWindow) => {
                const confirmedContextWindow =
                  confirmedFinalWindow ?? confirmedGuardContextWindow;
                return window.electronAPI.maker.setModel(
                  sessionId,
                  modelId,
                  newProviderId,
                  expectedAgentSwitchRevision,
                  {
                    effort: atomicEffort,
                    fastMode: restoredFast,
                    ...(targetThinking !== undefined ? { thinking: targetThinking } : {}),
                    ...(confirmedContextWindow ? { confirmedContextWindow } : {}),
                  } as {
                    effort: string | null;
                    fastMode: boolean | 'ultrafast';
                    thinking?: boolean;
                    confirmedContextWindow?: number;
                  },
                );
              },
            );
          if (!accepted) {
            rollbackProviderAfterPersistFailure = null;
            return false;
          }
          if (setModelResult?.superseded) {
            rollbackProviderAfterPersistFailure = null;
            return false;
          }
          const deferredUntilTurnEnd = setModelResult?.deferred === true;
          rollbackProviderAfterPersistFailure = null;
          const effortCoordinator = effortChangeCoordinatorRef.current;
          effortCoordinator.setCommittedEffort(sessionId, eff);
          if (deferredUntilTurnEnd) {
            effortCoordinator.suppressRuntimeEffort(sessionId);
            toast.success(t('newChat.chatInput.credentialSwitchDeferred'), { duration: 4000 });
          }
          applyProviderSelection();
          syncSessionDraftModelPrefs(
            modelId,
            { effort: eff, fast: restoredFast },
            {
              activeProviderId: newProviderId,
              memoryProviderId: newProviderId,
              markModelChoice: true,
            },
          );
          if (currentModelAgentKind && newProviderId) {
            modelMemory?.setFast(currentModelAgentKind, newProviderId, modelId, restoredFast);
          }
          // fast live 同步:host 已原子落 DB/runtime,这里只更新 renderer 快照。
          // 目标模型支持 fast 时把恢复值推进快照(切来源 / 同来源换模型都覆盖);
          // 不支持 fast 的模型交给 onModelDidChange 的关闭路径(保留 toast)。
          // deferred 时由 sessions:patched 回流。
          if (!deferredUntilTurnEnd && modelFastSupported(modelId, newProviderId)) {
            makerChatStore.mirrorSessionFields(sessionId, { fastMode: restoredFast });
          }
        }
        onModelDidChange?.(modelId);
        onEffortDidChange?.(eff, sessionId);
        remember(modelId, eff);
        return true;
      };
      try {
        // 选源 reconcile:picker 传来新来源下应落到的模型(优先恢复该来源记忆的模型,其次当前
        // 模型不被 offer 时落到首个可用)。原子应用 model+effort+providerId(避免「先改 model
        // 再改 provider」的闭包 stale)。effort 优先用记忆带回的 reconciledEffort(resolveSwitchEffort 内校验)。
        if (reconciledModelId && reconciledModelId !== activeModel) {
          return await applyModelAndEffort(
            reconciledModelId,
            resolveSwitchEffort(reconciledModelId, newProviderId, reconciledEffort),
          );
        }
        // 同模型只切来源:effort/fast 采用同一份 (agent,model) 全局预设,但仍按新来源 capability
        // 校验;不支持的档位回落模型默认。reconciledEffort(来源切换 hint,当前 picker 不传)
        // 仍受支持时优先。
        const { efforts, defaultEffort } = resolveModelEfforts(activeModel, newProviderId);
        const providerEffort =
          modelMemory && currentModelAgentKind && newProviderId
            ? modelMemory.getEffort(currentModelAgentKind, newProviderId, activeModel)
            : undefined;
        // provider task 可能排在 effort commit 后执行；此处必须在 lane 内重新读取最新值，
        // 不能用点击时闭包里的 activeEffort 把刚提交的 effort 写回旧档。
        const committedActiveEffort = sessionId
          ? (effortChangeCoordinatorRef.current.getCommittedEffort(sessionId) ?? activeEffort)
          : activeEffort;
        const targetEffort = resolveProviderSwitchEffort({
          efforts,
          defaultEffort,
          providerEffort,
          preferred: reconciledEffort,
          fallbackEffort: committedActiveEffort,
        });
        // applyModelAndEffort 同时按新来源 capability 校验 fast,并把 (activeModel, targetEffort)
        // 写回模型级全局预设。模型不变,model 字段照写 activeModel(幂等)。
        return await applyModelAndEffort(activeModel, targetEffort);
      } catch (err) {
        const rollbackProvider = rollbackProviderAfterPersistFailure as {
          model: string;
          providerId: string | null;
          seq: number;
        } | null;
        if (
          rollbackProvider &&
          sessionId &&
          rollbackProvider.seq === localRuntimeSwitchSeqBySessionRef.current.get(sessionId) &&
          !isRemoteSession
        ) {
          const rollbackThinking = resolveModelThinkingIntent({
            kind: currentModelAgentKind,
            providerId: rollbackProvider.providerId,
            modelId: rollbackProvider.model,
            memory: modelMemory,
            deviceLinkDeviceId,
          });
          await window.electronAPI.maker
            .setModel(sessionId, rollbackProvider.model, rollbackProvider.providerId, undefined, {
              effort: activeEffort,
              fastMode,
              ...(rollbackThinking !== undefined ? { thinking: rollbackThinking } : {}),
            })
            .catch((rollbackErr) => {
              log.warn('provider change rollback failed:', rollbackErr);
            });
        }
        log.warn('provider change failed:', err);
        showModelSwitchFailure(err, newProviderId, reconciledModelId ?? activeModel);
        return false;
      }
    },
    [
      sessionId,
      activeModel,
      activeEffort,
      deviceLinkDeviceId,
      initialProviderId,
      currentModelAgentKind,
      resolveSwitchEffort,
      resolveModelEfforts,
      resolveFast,
      onModelDidChange,
      onEffortDidChange,
      handleFastModeChange,
      persistFastModeChange,
      onProviderDidChange,
      modelMemory,
      syncSessionDraftModelPrefs,
      fastMode,
      modelFastSupported,
      selectedProviderId,
      effectiveSourceId,
      t,
      confirmModelSwitchContextGuard,
      setModelWithFinalWindowConfirmation,
      performAgentSwitch,
      remoteAtomicModelSelectionSupported,
      showModelSwitchFailure,
      settingsLocked,
      sessionAgentSwitchSupported,
      remoteHostId,
      runtimeAgentKind,
    ],
  );

  const handleProviderChange = useCallback(
    (
      newProviderId: string | null,
      reconciledModelId?: string,
      reconciledEffort?: Effort,
      expectedAgentSwitchRevision?: number,
      reconciledFast?: boolean | 'ultrafast',
    ): Promise<void | boolean> => {
      const remoteDeviceId = sessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sessionId))
        : undefined;
      if (sessionId && !remoteDeviceId) {
        return effortChangeCoordinatorRef.current.enqueue(sessionId, () =>
          performProviderChange(
            newProviderId,
            reconciledModelId,
            reconciledEffort,
            expectedAgentSwitchRevision,
            reconciledFast,
          ),
        );
      }
      return performProviderChange(
        newProviderId,
        reconciledModelId,
        reconciledEffort,
        expectedAgentSwitchRevision,
        reconciledFast,
      );
    },
    [deviceLinkDeviceId, performProviderChange, sessionId],
  );

  // performAgentSwitch 的"选回当前引擎"分支经 ref 调用(两 handler 声明在其后,TDZ)。
  sameEngineReselectRef.current = {
    byProvider: (providerId, modelId, expectedRevision, effort, fastMode) =>
      performProviderChange(providerId, modelId, effort, expectedRevision, fastMode),
    byModel: (modelId, expectedRevision) => performModelChange(modelId, expectedRevision),
  };

  // 模型组「换到 X 继续」(model-groups.md §6.1)：与在选择器里点中这一行同一条链路 —— 跨引擎行
  // 走 sessionEngineFilter.onCrossEngineSelect 登记切换意图，判定同 useUnifiedRowActions
  // 的 shouldCrossEngine；同引擎走 handleProviderChange。拿不到跨引擎入口时不替用户换引擎。
  // 每次渲染后换成最新闭包(与 performAgentSwitchRef 同理)；卸载时收回，横幅不会调到已离开的任务。
  useEffect(() => {
    if (!sessionModelPickRef || !sessionId) return;
    const pick: SessionModelPick = async ({ agent, providerId, modelId, effort, fastMode: targetFastMode, agentDeviceId: targetAgentDeviceId }) => {
      const targetLocation = targetAgentDeviceId === undefined ? effectiveAgentDeviceId : targetAgentDeviceId;
      const crossLocation = targetLocation !== effectiveAgentDeviceId;
      if (crossLocation) {
        if (!sessionAgentSwitchSupported || remoteHostId) return false;
        return performAgentSwitchRef.current(agent, modelId, providerId, {
          ...(effort ? { effort } : {}),
          ...(targetFastMode !== undefined ? { fastMode: targetFastMode } : {}),
          agentDeviceId: targetLocation,
        });
      }
      if (!sessionEngineFilter) {
        if (agent !== runtimeAgentKind) return false;
        return (await handleProviderChange(providerId, modelId, effort, undefined, targetFastMode)) !== false;
      }
      const runtime = sessionEngineFilter.runtimeAgent;
      const pending = sessionEngineFilter.pendingTarget;
      const crossEngine = runtime === undefined || agent !== runtime || (pending !== undefined && pending !== runtime);
      if (crossEngine) {
        return sessionEngineFilter.onCrossEngineSelect({
          providerId,
          modelId,
          targetAgent: agent,
          effort: effort ?? '',
          ...(targetFastMode !== undefined ? { fast: targetFastMode } : {}),
        });
      }
      return (await handleProviderChange(providerId, modelId, effort, undefined, targetFastMode)) !== false;
    };
    sessionModelPickRef.current = pick;
    return () => {
      if (sessionModelPickRef.current === pick) sessionModelPickRef.current = null;
    };
  });

  const handleNavigateToProviders = useCallback((target?: ProvidersNavigationTarget) => {
    navigate(providersSettingsPath(target));
  }, [navigate]);

  const handleReconnectSource = useCallback(() => {
    const params = new URLSearchParams({ tab: 'providers' });
    if (activeProviderId) params.set('connect', activeProviderId);
    if (activeModel) params.set('model', activeModel);
    if (currentModelAgentKind) params.set('agent', currentModelAgentKind);
    navigate(`/settings?${params.toString()}`);
  }, [navigate, activeProviderId, activeModel, currentModelAgentKind]);

  const handlePermissionModeChange = useCallback(
    async (newMode: PermissionMode, options?: { confirmFullAccess?: boolean }) => {
      if (settingsLocked) return;
      // 列表里直接选择完全访问不再确认; 只有快捷键轮切(options.confirmFullAccess)保留确认。
      const previousMode = activePermissionModeRef.current;
      if (options?.confirmFullAccess && requiresFullAccessConfirmation(previousMode, newMode)) {
        const confirmed = await confirmDialog({
          title: t('newChat.chatInput.fullAccessConfirmation.title'),
          description: t('newChat.chatInput.fullAccessConfirmation.description'),
          // 逐类权限清单(文件 / 终端命令 / 网络)+ 高风险操作仍确认的脚注。
          content: <FullAccessConfirmContent />,
          // 高风险授权:开场朗读必须覆盖清单全文,SR 用户听全权限再确认。
          describeContent: true,
          // 带清单的确认框放宽到 440(§4:普通确认 400,富内容可适度放宽)。
          maxWidth: 440,
          confirmText: t('newChat.chatInput.fullAccessConfirmation.confirm'),
          cancelText: t('newChat.chatInput.fullAccessConfirmation.cancel'),
          // 警示三角跟随按钮文字颜色,不引入新语义色;高风险升级的视觉提醒。
          confirmIcon: <TriangleAlert size={14} />,
        });
        if (!confirmed) return;
      }
      try {
        if (sessionId) {
          if (getSessionDeviceId(sessionId)) {
            // 控制端纯镜像:运行时隧道 setPermissionMode,被控端持久化后广播回流更新分片。
            await makerApiFor(sessionId).setPermissionMode(sessionId, newMode);
          } else {
            // Host 串行完成运行时、持久化和失败恢复，界面只等待最终结果。
            await window.electronAPI.maker.setPermissionMode(sessionId, newMode);
          }
        }
        // SSoT: notify parent so it refreshes `session.permissionMode` → props update.
        onPermissionModeDidChange?.(newMode);
      } catch (err) {
        log.warn('permission change failed:', err);
        toast.error(t('newChat.chatInput.permissionSwitchFailed'));
      }
    },
    [sessionId, onPermissionModeDidChange, t, confirmDialog, settingsLocked],
  );
  useEffect(() => {
    handlePermissionModeChangeRef.current = handlePermissionModeChange;
  }, [handlePermissionModeChange]);

  const handleFolderSelect = useCallback(
    async (folderPath: string) => {
      addRecentFolder(folderPath);
      try {
        if (sessionId) {
          await sessionService.update(sessionId, { workingDir: folderPath });
        }
        // Server succeeded → update UI。只有真实的同 session 目录修改才作废推荐；
        // session 切换时 initialWorkingDir 水合不走这里，不能误删目标 session 的缓存。
        turnGenRef.current += 1;
        showRecommendationRef.current = false;
        if (sessionId) dismissPromptRecommendation(sessionId);
        setWorkingDir(folderPath);
        onWorkingDirChange?.(folderPath);
      } catch {
        // Server failed → UI stays unchanged
      }
    },
    [sessionId, onWorkingDirChange],
  );

  const hasMessage = !isEditorEmpty(editor);
  const smartDraftMultiline =
    composerSendShortcutPreference === 'smart' &&
    isSmartComposerDraftMultiline({
      doc: editor && !editor.isDestroyed ? editor.state.doc : null,
      voiceBusyOnCurrentComposer,
      voiceDraftText: voiceInput.draftText,
    });
  renderSnapshotRef.current = composerRenderSnapshot(trigger, hasMessage, smartDraftMultiline);
  const composerSendShortcutLabel = getComposerSendShortcutLabel(
    composerSendShortcutPreference,
    window.electronAPI?.platform,
    composerSendShortcutPreference === 'smart' ? { multiline: smartDraftMultiline } : undefined,
  );
  const hasComposerPayload = hasMessage || hasPreparedOrPendingAttachments || browserComments.length > 0;
  const hasVoiceDraftText = voiceBusyOnCurrentComposer && voiceInput.draftText.trim().length > 0;
  const recommendationComposerState = {
    enabled: recommendationEnabled,
    hydrated:
      hasHydratedRef.current &&
      storageKeyForDraftRef.current === storageKey &&
      !isRestoringRef.current,
    hasMessage,
    hasAttachments: hasPreparedOrPendingAttachments,
    hasBrowserComments: browserComments.length > 0,
    hasVoiceDraftText,
    mutationLocked: composerMutationLocked || showStopButton,
  };
  const recommendationComposerReady = isComposerReadyForPromptRecommendation(recommendationComposerState);
  // 预测用的「已确认会话引擎」：插件引擎(ACP)任务没有内置 Harness 身份(runtimeAgentKind 为
  // null)，但会话已确认为 ACP 时 pluginEngineSession 在。启用条件、回调入口与 IPC 参数
  // 共用这一个值；两者都没有 = 会话信息未就绪，等待，不拿模型选择器默认值补成 claude-code
  // (#13694：错标的请求会被主进程按 DB 的 dbAgentKind 拒绝)。
  const predictionAgentKind = promptRecommendationAgentKind({
    isPluginEngineSession: !!pluginEngineSession,
    runtimeAgentKind,
  });
  usePromptRecommendationPrediction({
    sessionId,
    recommendation,
    snapshotRevision: completedReplyRevision ?? undefined,
    canPredict:
      recommendationComposerReady && !!editor && !editor.isDestroyed &&
      deviceLinkDeviceId !== undefined && predictionAgentKind != null &&
      hasPredictionMessages && !remoteHostId,
    predict: async (revision, isCurrent) => {
      if (!sessionId || predictionAgentKind == null) return null;
      // 素材仍由 Main 从 DB 读取；远程任务经 sticky 路由交给被控电脑。
      const result = await predictPromptUntilDisabled(makerApiForSticky(sessionId), {
        sessionId,
        // 插件引擎任务按 'acp' 请求：推荐只用辅助模型链，主进程据此核对任务没有换引擎。
        agentKind: predictionAgentKind,
        messages: (messages ?? []).slice(-20).map(({ role, content }) => ({ role, content })),
        workingDir: workingDirRef.current ?? undefined,
        turnGen: turnGenRef.current,
        completionRevision: revision,
      }, isCurrent);
      return result?.prompt ?? null;
    },
  });
  // 推荐 overlay 的可见判据:开关开启 + 有推荐词 + 输入框空 + 无附件/浏览器评论/语音草稿 + 输入框未锁定。
  // composerMutationLocked 涵盖 disabled、sendDispatchInFlight、当前输入框所属语音及远程只读/锁定状态。
  const showRecommendationOverlay = shouldShowComposerPromptRecommendation({
    ...recommendationComposerState,
    prompt: recommendedPrompt,
  });
  // handleKeyDown 的稳定闭包只按真实可见性接受 Tab，避免隐藏推荐被误填入。
  showRecommendationRef.current = showRecommendationOverlay;
  // 首页建议悬停预览:输入框锁定(发送中 / 语音占用 / 禁用)时不预览,免得遮住进行中的状态。
  // 预览期间有按键或硬件动作时撤掉本次预览、露出真实正文(闸门见 handleKeyDown 与硬件动作订阅);
  // 建议移开后复位。
  const [dismissedPreviewPrompt, setDismissedPreviewPrompt] = useState<string | null>(null);
  if (!previewPrompt && dismissedPreviewPrompt !== null) setDismissedPreviewPrompt(null);
  const showPromptPreview =
    !!previewPrompt && previewPrompt !== dismissedPreviewPrompt && !composerMutationLocked;
  const voiceHintEmpty =
    !!editor && !editor.isDestroyed && composerDocIsEmpty(editor.state.doc) && !hasVoiceDraftText;
  // 已有推荐或建议预览优先于语音入门提示；实际录音仍由输入框锁定状态切换为录音指引。
  const voiceHint = voiceHintEmpty
    ? voiceBusyOnCurrentComposer && voiceInput.state === 'listening'
      ? t(
          composerVoiceHolding || voiceButtonHolding
            ? 'newChat.chatInput.voiceInput.speakRelease'
            : 'newChat.chatInput.voiceInput.speakPressAgain',
        )
      : !showRecommendationOverlay &&
          !showPromptPreview &&
          composerVoiceHovered &&
          composerVoiceHoverHintReady &&
          composerLongPressVoiceInputEnabled &&
          !composerTypingLocked
        ? t('newChat.chatInput.voiceInput.holdComposer')
        : null
    : null;
  promptPreviewInputGuardRef.current = () => {
    if (!showPromptPreview) return false;
    setDismissedPreviewPrompt(previewPrompt ?? null);
    return true;
  };
  useEffect(() => {
    onMutationLockChange?.(composerMutationLocked);
  }, [composerMutationLocked, onMutationLockChange]);
  // 预览是 absolute overlay,绝不改变输入框高度:一旦撑高,下方建议行会被挤离鼠标,触发
  // 移出→预览收起→行移回的闪烁。只用编辑区及其与下一块(工具栏)之间现有的空白,按能容纳的
  // 行数截断并以省略号提示;点击填入后全文进入输入框,可滚动查看。
  const promptPreviewRef = useRef<HTMLDivElement>(null);
  const [promptPreviewLines, setPromptPreviewLines] = useState(1);
  useLayoutEffect(() => {
    const preview = promptPreviewRef.current;
    const editorBlock = preview?.parentElement;
    const card = editorBlock?.closest<HTMLElement>('[data-split-group-composer-drop-target]');
    if (!showPromptPreview || !preview || !editorBlock || !card) return;
    let cardChild: HTMLElement = editorBlock;
    while (cardChild.parentElement && cardChild.parentElement !== card) {
      cardChild = cardChild.parentElement;
    }
    const measure = () => {
      let next = cardChild.nextElementSibling;
      while (next && ['absolute', 'fixed'].includes(getComputedStyle(next).position)) {
        next = next.nextElementSibling;
      }
      const cardStyle = getComputedStyle(card);
      const limit = next
        ? next.getBoundingClientRect().top
        : card.getBoundingClientRect().bottom -
          parseFloat(cardStyle.paddingBottom) -
          parseFloat(cardStyle.borderBottomWidth);
      const previewStyle = getComputedStyle(preview);
      const lineHeight = parseFloat(previewStyle.lineHeight) || 22;
      const padding = parseFloat(previewStyle.paddingTop) + parseFloat(previewStyle.paddingBottom);
      const available = limit - editorBlock.getBoundingClientRect().top - padding;
      setPromptPreviewLines(Math.max(1, Math.floor(available / lineHeight)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame === 'undefined') {
        measure();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(card);
    observer.observe(editorBlock);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [showPromptPreview]);
  // 可见推荐本身就是一次可发送输入：按钮点击时会先把它同步写入正文，再走现有发送链。
  const canSend = hasComposerPayload || showRecommendationOverlay;
  const makeNeedsNoModel = CINDY_MAKE_ENABLED && (noConnectedSource || selectedSourceDisconnected) && !!editor &&
    !hasPreparedOrPendingAttachments && classifyCindyMakeCommand(
      serializeEditorContent(editor).text, slashCommandsReady ? mergedCommands : null,
    ).kind === 'start';
  const [voiceReleaseToSendActive, setVoiceReleaseToSendActive] = useState(false);
  const sourceGateApplies = !makeNeedsNoModel && !canAttemptBaselineRecovery && (noConnectedSource || selectedSourceDisconnected);
  const commonSendDisabled = queueEditActive
    ? Boolean(
        disabled || sendBlocked || waitingForFolders ||
          sendDispatchInFlight ||
          voiceBusyOnCurrentComposer ||
          (!hasMessage && !hasPreparedOrPendingAttachments),
      )
    : Boolean(
    disabled || sendBlocked || sessionModelLoading || waitingForFolders ||
    // device-link 模型目录仍在读取或真实失败 → 禁止旧快照继续发送；旧端明确
    // unsupported 已由 remoteModelListStatus 归并为 ready，不会误伤兼容回退。
    remoteModelListBlocked ||
    // host 尚未完成切换意图登记时不能发送，否则 maker:send 可能先被旧引擎消费。
    agentSwitchInFlight ||
    sendDispatchInFlight ||
    (!voiceBusyOnCurrentComposer && !canSend && !hasVoiceDraftText) ||
    (voiceBusyOnCurrentComposer &&
      (voiceInput.state === 'submitting' || voiceInput.state === 'refining')),
  );
  const modeBlocked = (mode: MessageDeliveryMode) => !queueEditActive && sourceGateApplies &&
    !(canRecoverManagedSource && mode === 'queue');
  const sendButtonDisabled = commonSendDisabled || modeBlocked(defaultDeliveryMode);
  // Send / Stop 双槽语义 (voice busy = voiceInput.isBusy = listening|submitting|refining,
  // 判定为何用 isBusy 而不是 isListening 见下方第三段):
  // - 主槽 (最右, 永远占位, sendButtonRef 钉在这里):
  //     · 发送瞬间 (inflight=true) → Stop  (Send 原位被替换, 不抖左侧 layout)
  //     · streaming idle (无内容 且 无 voice busy) → Stop  (取代 Send 占主槽)
  //     · 其它 (idle / streaming+canSend / voice busy) → Send
  // - 次槽 (语音按钮左边, 即本组最左; 仅 streaming+(canSend||voice busy)+!inflight 时出现): Stop
  // 设计意图: Send 是最显眼的主行动按钮, 应当永远在最右; streaming idle 时由 Stop 顶替
  // Send 主槽 (原位替换, 不抖); streaming 中用户输入下一条要送入 PendingQueue 时, Send 回
  // 到主槽, Stop 退到次槽. sendDispatchInFlight 锁次槽, 避免 send 瞬间主槽 Send→Stop 切换
  // 的同帧再多出一个 Stop 把模型选择推一下又复位的 bug.
  //
  // 次槽必须在语音按钮**左边**, 不能夹在语音与 Send 之间 (2026-07-25): 本组右对齐, 语音
  // 按钮永远紧邻主槽左侧, 于是它的右边缘恒等于「容器右 - 主槽宽 - gap」, 与是否 streaming /
  // 是否有草稿 / 是否录音全部无关 —— 录音时计时胶囊只向左生长, 原来的麦克风命中点始终留在
  // 按钮内, 用户可以"原地再点一下"停止录音. 若把 Stop 塞进语音与 Send 之间, 语音按钮会随
  // Stop 的出现/消失整格横跳, 而它让出的位置正好被 Stop 占据, 原地再点一下就会误停任务.
  //
  // 槽位判定用 isBusy 而不是 isListening (2026-07-25): 停止录音的瞬间 state 就离开
  // listening 进入 submitting/refining, 但转写文本要等润色完才落进草稿, 中间这一小段
  // canSend 仍是 false —— 若按 isListening 判定, 这一帧会退化成"streaming idle", Stop 弹
  // 回主槽、Send 消失, 等草稿落地再弹回来, 肉眼可见闪一下. isBusy 覆盖整个语音生命周期
  // (listening + submitting + refining), 让槽位从开录到润色结束保持不变; 润色期间主槽是
  // 禁用态 Send (见 sendButtonDisabled), 停止任务的能力由次槽 Stop 承担.
  const mainSlotIsStop =
    !queueEditActive &&
    showStopButton &&
    (sendDispatchInFlight || (!canSend && !voiceBusyOnCurrentComposer));
  const showSecondaryStop =
    !queueEditActive &&
    showStopButton &&
    (canSend || voiceBusyOnCurrentComposer) &&
    !sendDispatchInFlight;
  // Companion-only idle action: keep the existing send/stop slots and voice-release
  // target. Recording/refinement, active call on this session, and queue editing
  // must never become "start call".
  // A recommendation is still a suggestion: keep the call available until the
  // user accepts it into the draft. Its Tab/click acceptance and Enter send remain available.
  const mainSlotIsVoice = Boolean(
    onStartVoiceConversation &&
      !voiceConversationActive &&
      !queueEditActive &&
      !mainSlotIsStop &&
      !hasComposerPayload &&
      !hasVoiceDraftText &&
      !voiceBusyOnCurrentComposer,
  );
  // 任务运行中（或队列暂停）、主槽是可用的发送键、当前界面能插话时,这条消息有「排队 / 插话」两种发法:
  // 发送键的悬停提示换成 SendDeliveryTip。录音、编辑排队消息、松手发送期间保持原有提示。
  const deliveryChoiceAvailable =
    deliveryChoiceContext &&
    canSteerInCurrentContext &&
    !queueEditActive &&
    !mainSlotIsStop &&
    !mainSlotIsVoice &&
    !voiceBusyOnCurrentComposer &&
    !voiceReleaseToSendActive &&
    !commonSendDisabled && (!modeBlocked(runningDeliveryMode) || !modeBlocked(alternateDeliveryMode));
  // Enter 是发送键时,修饰键+Enter 与修饰键+点击按另一种方式发这一条。
  const modifierSendsAlternate = composerSendShortcutPreference === 'enter';
  // Automatic actions must observe the same gates as the current Send button
  // before consuming their one-shot request, including during subscription effects.
  composerCanSubmitRef.current = !queueEditActive && !sendButtonDisabled;
  useEffect(() => {
    voiceInputCanStopAndSendRef.current = !queueEditActive && !sendButtonDisabled;
  }, [queueEditActive, sendButtonDisabled]);
  const canReleaseVoiceToSend = Boolean(
    !disabled && (voiceInput.isListening || canSend || hasVoiceDraftText),
  );
  const folderBasename = workingDir ? workingDir.split(/[\\/]/).pop() : null;

  // Queue bubbles live in MessageStream; only composer-specific content is fused here.
  const showTopSlot = !!topSlot;
  const showFusedWrapper = showTopSlot;
  const isCreateAgentVariant = visualVariant === 'create-agent';
  // split-pane 同时打开侧栏 / 会话 / 浏览器时，普通会话 composer 也会落到窄容器。
  // 这里必须按 card 实际宽度统一切 compact，而不是只照顾 create-agent；否则普通
  // 会话仍走两组 max-content flex，长模型名会把权限入口挤进语音 / 发送固定动作区。
  const useNarrowToolbar = narrowToolbar || autoNarrowToolbar;
  const useCompactMiddleToolbar =
    isCreateAgentVariant && (toolbarWidthMeasured ? autoNarrowToolbar : narrowToolbar);
  const useUltraCompactToolbar =
    useNarrowToolbar && (!toolbarWidthMeasured || toolbarWidthMode === 'ultra' || toolbarWidthMode === 'tight');
  // A busy voice or secondary stop action can expand the fixed controls at any
  // width. Let the plugin lane and the other controls wrap before they overlap.
  const allowToolbarWrap = toolbarWidthMode === 'tight' ||
    (useUltraCompactToolbar && voiceInput.isListening) ||
    (hasPluginToolbar && (useUltraCompactToolbar || voiceBusyOnCurrentComposer || showSecondaryStop));
  const pluginHeader = pluginUiCandidates.header && !remoteHostId && !deviceLinkDeviceId
    ? <PluginUiSlot position="composer.header" sessionId={sessionId} /> : null;

  const permissionControlsDisabled =
    runtimeControlsDisabled || sendDispatchInFlight || waitingForFolders || settingsLocked || sharedGuest;
  const planModeIndicatorDisabled =
    runtimeControlsDisabled || sendDispatchInFlight || waitingForFolders || voiceBusyOnCurrentComposer;

  return <PluginUiComposerActionScope sessionId={composerActionSessionId} editor={editor} disabled={composerMutationLocked}>
    <div className="relative flex w-full flex-col items-center gap-4 [&>[data-plugin-composer-header]]:-mb-2" data-chat-input-root>
      {pluginUiCandidates.completion.length > 0 && <PluginUiCompletionBridge
        entries={pluginUiCandidates.completion} sessionId={sessionId ?? null} onResult={setPluginCompletionResult}
        request={pluginCompletionKey && !composerMutationLocked && (slashOpen || typedAtOpen) && trigger.kind !== 'none'
          ? { key: pluginCompletionKey, trigger: trigger.kind === 'at' ? '@' : '/', query: trigger.query, from: trigger.from } satisfies PluginUiCompletionRequest
          : null} />}
      {makePreflight && makePreflight.sessionId === sessionId && (
        <CindyMakePreflightDialog
          {...makePreflight}
          onOpenChange={(open) => !open && setMakePreflight(null)}
        />
      )}
      {/* 计划模式激活态 chip(输入框上方,与 GoalIndicator 同形)。-mb-2 抵一部分
          root gap-4,让 chip 与输入框间距接近 GoalIndicator 的节奏。 */}
      {planModeEntry && planModeEnabled && (
        <div className="-mb-2 w-full">
          <PlanModeIndicator
            onExit={() => void onPlanModeChange?.(false)}
            disabled={planModeIndicatorDisabled}
          />
        </div>
      )}
      {/* Voice-input error (or the voiceprint filter notice) + attachment rejections (oversize / blocked /
          read-failed) share ONE floating slot above the input card — so they
          don't shrink the typing area and are clearly visible. They MUST live
          in a single flex-col container: two separate same-position absolute
          divs would overlap, and the later one in the DOM would hide the other.
          Stacked here (voice error on top, rejections below) so both stay
          visible when present simultaneously. */}
      {(voiceInput.lastError || showSpeakerFilteredNotice || rejections.length > 0) && (
        <div className="pointer-events-none absolute bottom-full left-0 right-0 z-page-float mb-2 flex flex-col items-center gap-1 px-3">
          {voiceInput.lastError ? (
            <VoiceInputStatusNotice
              message={voiceInput.lastError}
              actionLabel={voiceInput.canRetryRecognition ? t('voiceInputOverlay.retryRecognition') : undefined}
              onAction={voiceInput.canRetryRecognition ? () => { voiceInput.retryRecognition(); } : undefined}
              actionDisabled={voiceInput.isBusy}
            />
          ) : showSpeakerFilteredNotice ? (
            <VoiceInputStatusNotice tone="info" message={t('voiceInputOverlay.speakerFiltered')} />
          ) : null}
          {rejections.length > 0 && (
            <AttachmentRejectionStrip rejections={rejections} onDismiss={dismissRejection} />
          )}
        </div>
      )}
      {composerHeaderTarget === undefined ? pluginHeader : composerRegionVisible && pluginHeader &&
        composerHeaderTarget && createPortal(pluginHeader, composerHeaderTarget)}
      {/* When the pending-queue panel is visible, the wrapper div owns the
          border + corner radius + focus-within highlight. Both inner halves
          (panel + input card) become borderless sections, so a focus on the
          input lights up the entire composite card edge — no kink at the
          panel-input seam. When no panel is visible, the wrapper is a plain
          flex container and the input card carries its own border (legacy
          path, NewMakerDraftRoute relies on this). */}
      {/* Palette anchor layer — palettes (slash / at-mention) use `absolute
          bottom-full`, so their anchor must be the WHOLE merged card: anchoring
          inside the input card made them cover the pending-queue panel stacked
          above it. They can't live inside the wrapper either — fused mode is
          `overflow-hidden` (corner clipping) and would clip the popover away.
          Hence this extra `relative` layer around the wrapper. It also serves
          as the outside-click boundary for collapsing the expanded queue tail
          (see paletteAnchorRef) — palette clicks are "inside". */}
      <div ref={paletteAnchorRef} className="relative w-full">
        <ComposerCard
          ref={mergedCardRef}
          framed={showFusedWrapper}
          className={cn('flex w-full flex-col gap-0', showFusedWrapper && 'overflow-hidden')}
        >
          {showTopSlot && (
            <div className="border-b border-[var(--chat-input-border)] px-[11px] py-2">
              {topSlot}
            </div>
          )}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: this area handles drag/drop; keyboard attachment flow uses the picker controls. */}
          <ComposerCard
            framed={!showFusedWrapper}
            className={cn(
              COMPOSER_CONTENT_CLASS,
              'max-h-[300px]',
              // 新建对话框内容列变宽后适当加高编辑区,让整框比例更舒展(用户改稿 2026-07-22)。
              isCreateAgentVariant && 'min-h-[140px]',
            )}
            data-split-group-composer-drop-target
            onPointerDown={handleComposerLongPressPointerDown}
            onPointerOver={(event) => {
              const editorDom = editor && !editor.isDestroyed ? editor.view.dom : null;
              setComposerVoiceHovered(
                (event.target instanceof Element && !!editorDom?.contains(event.target)) ||
                isComposerBlankPointerTarget(event.target, event.currentTarget, editorDom, event),
              );
            }}
            onPointerLeave={() => setComposerVoiceHovered(false)}
            // 卡片里的空白(文字行下方的空隙、工具栏两组按钮之间的空档、四周
            // padding)没有元素承接点击:浏览器默认会把焦点从 contenteditable 撤到
            // <body>,正在输入的光标凭空消失;而点空白又该能进入输入态。所以先
            // preventDefault 掉这次默认的焦点转移,再按需补一次不带坐标的 focus ——
            // 「进入输入态」归空白区,「定位插入点」只归点击文字那一行。
            onMouseDown={(event) => {
              handleComposerLongPressMouseDown(event);
              if (event.button !== 0) return;
              if (
                !isComposerBlankPointerTarget(
                  event.target,
                  event.currentTarget,
                  editor && !editor.isDestroyed ? editor.view.dom : null,
                  event,
                )
              ) {
                return;
              }
              event.preventDefault();
              if (!editor || editor.isDestroyed) return;
              const { selection, doc } = editor.state;
              const intent = resolveComposerBlankFocusIntent({
                isDestroyed: editor.isDestroyed,
                isEditable: editor.isEditable,
                isFocused: editor.isFocused,
                caretAtDocStart: selection.empty && selection.from === Selection.atStart(doc).from,
              });
              if (intent === 'keep-caret') editor.commands.focus();
              else if (intent === 'doc-end') editor.commands.focus('end');
            }}
            onDropCapture={(event) => {
              if (!isComposerAttachmentDrag(event.dataTransfer)) return;
              event.preventDefault();
              event.stopPropagation();
              dragCounterRef.current = 0;
              setIsDragOver(false);
              composerMentionDragActiveRef.current = false;
              internalMentionDragActiveRef.current = false;
              setMentionDragCaret(editor, null);
              onComposerDropHandled?.();
              const ticket = event.dataTransfer.getData(COMPOSER_ATTACHMENT_MIME);
              if (!ticket || !sessionId || !canReceiveComposerDrag()) {
                toast.error(t('mcpApps.composerDragFailed'));
                return;
              }
              void window.electronAPI.maker.redeemComposerAttachmentDrag({ sessionId, ticket })
                .catch(error => toast.error(t(composerAttachmentDropError(error))));
            }}
            onDragEnter={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (isComposerAttachmentDrag(e.dataTransfer) && !canReceiveComposerDrag()) return;
              const firstEnter = dragCounterRef.current === 0;
              if (firstEnter && !isComposerAttachmentDrag(e.dataTransfer) && Array.from(e.dataTransfer.types).includes(COMPOSER_MENTION_MIME)) {
                composerMentionDragActiveRef.current = true;
                if (editor && !editor.isDestroyed) {
                  lastComposerSelectionFromRef.current = editor.state.selection.from;
                }
              }
              dragCounterRef.current += 1;
              if (firstEnter && !internalMentionDragActiveRef.current) {
                setIsDragOver(true);
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (isComposerAttachmentDrag(e.dataTransfer)) {
                e.dataTransfer.dropEffect = canReceiveComposerDrag() ? 'copy' : 'none';
                return;
              }
              if (internalMentionDragActiveRef.current && editor && !editor.isDestroyed) {
                const dropPos =
                  editor.view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos ?? null;
                setMentionDragCaret(editor, dropPos);
                e.dataTransfer.dropEffect = 'move';
              } else {
                e.dataTransfer.dropEffect = 'copy';
              }
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              e.stopPropagation();
              dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
              if (dragCounterRef.current === 0) {
                setIsDragOver(false);
                composerMentionDragActiveRef.current = false;
                internalMentionDragActiveRef.current = false;
                setMentionDragCaret(editor, null);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              dragCounterRef.current = 0;
              setIsDragOver(false);
              if (composerMutationLocked) return;
              onComposerDropHandled?.();
              // .cindy / .cshare 已被窗口级 capture 接管(装入 / 导入链路),
              // 这里只清理拖拽 UI 状态,不当附件消费。
              if (isGlobalDropIntercepted(e.nativeEvent)) {
                composerMentionDragActiveRef.current = false;
                internalMentionDragActiveRef.current = false;
                setMentionDragCaret(editor, null);
                return;
              }
              const mentionInserted = insertComposerMentionDrop(e);
              composerMentionDragActiveRef.current = false;
              internalMentionDragActiveRef.current = false;
              setMentionDragCaret(editor, null);
              if (mentionInserted) {
                return;
              }
              if (insertSessionLinkDrop(e)) {
                return;
              }
              // 意识面板拖来的产物(cindy-ghost:// 媒体地址):走引渡链路——
              // main 验归属后,图片落图片附件、视频落路径引用的 file 附件(托盘可见)。
              // 键用 storageKey(= draftKey ?? sessionId):新建会话草稿态没有
              // sessionId,附件落草稿命名空间,发送时 rehomeDraftAttachments 迁移。
              const ghostMediaUri = getGhostMediaHandoverFromDataTransfer(e.dataTransfer);
              if (ghostMediaUri) {
                if (storageKey) void attachGhostMediaToSession(ghostMediaUri, storageKey, t);
                return;
              }
              const attachDroppedItems = (
                items: Pick<DroppedFileItems, 'files' | 'directories'>,
              ) => {
                for (const directory of items.directories) {
                  let folderPath = '';
                  try {
                    folderPath = window.electronAPI.getFilePath(directory);
                  } catch {
                    /* ignore */
                  }
                  if (folderPath) addFolderPath(folderPath, directory);
                }
                if (items.files.length > 0) addFiles(items.files);
              };
              const droppedItems = getDroppedFileItems(e.dataTransfer);
              attachDroppedItems(droppedItems);
              if (droppedItems.unclassified.length > 0) {
                void classifyUnclassifiedDroppedItems(droppedItems.unclassified, {
                  getFilePath: (file) => window.electronAPI.getFilePath(file),
                  classifyPath: (path) =>
                    window.electronAPI.localDb.sessionShare.classifyPath({ path }),
                }).then(attachDroppedItems);
              }
            }}
          >
            {/* Drop overlay (F-FI-1) */}
            {(isDragOver || externalDragOver) && (
              <div
                className={cn(
                  'pointer-events-none absolute inset-0 z-raised',
                  // 输入框卡片圆角与对话页统一为 12px(用户定稿 2026-07-22);create-agent
                  // 不再用 Figma 的 6px,避免新建/对话两个框圆角不一致。
                  'rounded-xl',
                )}
                style={{
                  backgroundColor: 'var(--drop-overlay-bg)',
                  border: '2px dashed var(--drop-overlay-border)',
                }}
              />
            )}

            {/* Browser comment chip:页面评论收敛为一个「N 条注释」胶囊,
            hover 浮出逐条预览(截图缩略 + 目标标签 + 评论文字,可逐条删),
            X 清空全部。发送时序列化为 `# Browser comments:` 段 + 截图附件。 */}
            {browserComments.length > 0 && (
              <div className="pb-1.5">
                <div className="group/bcomment relative inline-flex">
                  <div
                    className="inline-flex items-center gap-1.5 rounded-full border py-1 pl-2.5 pr-2.5 text-12 group-hover/bcomment:pr-7"
                    style={{
                      borderColor: 'var(--border-default)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">
                      {t('chat.browserComment.count', { count: browserComments.length })}
                    </span>
                  </div>
                  <button
                    type="button"
                    aria-label={t('chat.browserComment.clear')}
                    disabled={composerMutationLocked}
                    onClick={clearBrowserComments}
                    className="absolute right-1 top-1/2 hidden h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40 group-hover/bcomment:inline-flex"
                    style={{
                      backgroundColor: 'var(--surface-chip)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <X className="h-3 w-3" />
                  </button>
                  {/* hover 预览:逐条评论(截图缩略 + 标签 + 文字),行内可单删。
                  与 quotes 预览不同,这里是可交互面板(pointer-events 开)。 */}
                  <div
                    className="absolute bottom-full left-0 z-page-overlay mb-2 hidden max-h-72 w-80 max-w-[70vw] flex-col gap-2 overflow-y-auto rounded-xl border p-3 group-hover/bcomment:flex"
                    style={{
                      backgroundColor: 'var(--surface-elevated)',
                      borderColor: 'var(--border-default)',
                      boxShadow: 'var(--shadow-menu)',
                    }}
                  >
                    {browserComments.map((item) => (
                      <div key={item.id} className="flex min-w-0 items-start gap-2">
                        <img
                          src={item.screenshot.url}
                          alt=""
                          className="h-9 w-14 shrink-0 rounded-lg border object-cover"
                          style={{ borderColor: 'var(--border-default)' }}
                          draggable={false}
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex items-center gap-1.5">
                            <span
                              className="inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-10 font-semibold"
                              style={{
                                backgroundColor: 'var(--focus-ring)',
                                color: '#fff',
                              }}
                            >
                              {item.markerNumber}
                            </span>
                            <span
                              // design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版）
                              className="inline-flex items-center rounded-[6px] px-1 py-px font-mono text-10"
                              style={{
                                backgroundColor: 'var(--surface-chip)',
                                color: 'var(--text-tertiary)',
                              }}
                            >
                              {commentPreviewTag(item)}
                            </span>
                          </span>
                          <span
                            className="line-clamp-2 whitespace-pre-wrap text-12 leading-[1.5]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {item.comment || t('chat.browserComment.noText')}
                          </span>
                        </div>
                        <button
                          type="button"
                          aria-label={t('chat.browserComment.removeOne')}
                          disabled={composerMutationLocked}
                          onClick={() => removeBrowserComment(item.id)}
                          className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40"
                          style={{
                            backgroundColor: 'var(--surface-chip)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Thumbnail strip (F-FI-3) — above EditorContent */}
            <ComposerFolderTransfers rows={folderTransfers.rows} onRemove={folderTransfers.remove} />
            {hasAttachments && (
              <ThumbnailStrip
                attachments={attachments}
                onRemove={composerMutationLocked ? () => undefined : removeFile}
                onUpdate={composerMutationLocked ? () => undefined : updateFile}
              />
            )}

            {/* Editor — 用负 margin 向右破出容器的 px-[11px],让 scrollbar 贴到圆角边;
             内层 ProseMirror 加 pr-[11px] 作为文字 gutter,视觉上文字宽度与原先一致。 */}
            <VoiceInputPointerHintLayer
              active={voiceBusyOnCurrentComposer}
              state={voiceInput.state}
              className="w-full"
            >
              <div
                className="relative w-full"
                // 推荐词生效时由 CSS 关掉原生 placeholder,避免两行字叠在一起。
                data-recommendation-active={showRecommendationOverlay ? 'true' : undefined}
                data-voice-hint-active={voiceHint ? 'true' : undefined}
                // 建议预览生效时由 CSS 隐去编辑器正文。
                data-prompt-preview-active={showPromptPreview ? 'true' : undefined}
              >
                <EditorContent
                  editor={editor}
                  className={cn(
                    'w-[calc(100%+11px)] -mr-[11px]',
                    // Disabled gets the same visual cue as the old textarea
                    composerMutationLocked && 'cursor-not-allowed opacity-60',
                    voiceBusyOnCurrentComposer && 'cursor-default [&_.ProseMirror]:caret-transparent',
                  )}
                  data-voice-draft-active={
                    voiceBusyOnCurrentComposer && voiceInput.draftText ? 'true' : undefined
                  }
                />
                {voiceHint && (
                  <div
                    data-testid="composer-voice-hint"
                    className="pointer-events-none absolute inset-x-0 top-0 py-[3px] pr-[11px] text-15 leading-[1.467] font-normal text-[var(--chat-input-placeholder-subtle)]"
                  >
                    {voiceHint}
                  </div>
                )}
                {/* 建议预览:排版与原生 placeholder 对齐,py-[3px] 同下方推荐词 overlay 的说明。 */}
                {showPromptPreview && (
                  <div
                    ref={promptPreviewRef}
                    data-testid="chat-input-prompt-preview"
                    aria-hidden="true"
                    style={{ WebkitLineClamp: promptPreviewLines }}
                    className={cn(
                      'pointer-events-none absolute inset-x-0 top-0 line-clamp-1 py-[3px] pr-[11px]',
                      'whitespace-pre-wrap break-words text-15 leading-[1.467] font-normal',
                      'text-[var(--chat-input-placeholder-subtle)]',
                    )}
                  >
                    {previewPrompt}
                  </div>
                )}
                {/* 字号 / 行高 / 颜色与原生 placeholder 对齐,单行截断防止长句撑高输入框。
                    py-[3px] 是镜像 .ProseMirror 的 py-[3px]:它的 -my-[3px] 会穿过这里
                    向外折叠(relative 不建立 BFC),于是 .ProseMirror 的 border box 贴在本
                    容器顶边、正文被自身 padding 推低 3px。overlay 不跟着补这 3px 就会高一行边距。
                    3px 属于 DESIGN.md §5 登记的输入区破出套组，不单独收到刻度。 */}
                {showRecommendationOverlay && !showPromptPreview && (
                  <div
                    className={cn(
                      'pointer-events-none absolute left-0 top-0 inline-flex max-w-full min-w-0 items-center py-[3px]',
                      'text-15 leading-[1.467] font-normal',
                      'text-[var(--chat-input-placeholder-subtle)]',
                    )}
                  >
                    <span className="min-w-0 truncate" aria-hidden="true">
                      {recommendedPrompt}
                    </span>
                    <button
                      type="button"
                      aria-label={`${t('newChat.chatInput.recommendationShortcut')}: ${recommendedPrompt ?? ''}`}
                      className={cn(
                        'pointer-events-auto ml-1 inline-flex h-4 min-w-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-current',
                        'bg-transparent px-0.5 text-11 font-normal leading-none text-inherit',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                      )}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={acceptPromptRecommendation}
                    >
                      {t('newChat.chatInput.recommendationShortcut')}
                    </button>
                  </div>
                )}
              </div>
            </VoiceInputPointerHintLayer>

            {inSessionGoalEnabled && (
              <NewGoalDialog
                open={newGoalOpen}
                onOpenChange={setNewGoalOpen}
                sessionId={sessionId}
                initialObjective={newGoalInitial}
                onCreated={() => {
                  // 目标的默认文字取自 composer,创建成功后清空原文(与发送后清空同款:
                  // 抑制 onUpdate 的 draft-save → 清内容 + 文件 + 页面评论 + 已存草稿)。
                  const ed = editorRef.current;
                  if (!ed || ed.isDestroyed) return;
                  isRestoringRef.current = true;
                  try {
                    ed.commands.clearContent(true);
                  } finally {
                    isRestoringRef.current = false;
                  }
                  discardFiles();
                  // 页面评论走丢弃语义(清 state + 清截图缓存):目标不接管评论截图,
                  // 与发送后清空(消息接管截图,不清缓存)不同,这里不清会留磁盘孤儿。
                  clearBrowserComments();
                  draftRef.current = null;
                  if (storageKey) clearComposerDraft(storageKey);
                }}
              />
            )}
            <div
              className={cn(
                // select-none 挂容器而非逐按钮:Chromium 的 user-select:none 只挡
                // "在元素上起选",从相邻可选区起拖再划入时按钮文字仍会被刷蓝
                // (同 sortable.css 侧栏行修过的 selection bleed),容器级禁选才挡得住。
                'mt-0.5 flex select-none items-center',
                allowToolbarWrap
                  ? 'min-w-0 flex-wrap justify-between gap-x-1 gap-y-1'
                  : useNarrowToolbar
                  ? 'min-w-0 flex-nowrap justify-between gap-2 overflow-hidden'
                  : effectiveCompactToolbar
                    ? isCreateAgentVariant
                      ? 'min-w-0 flex-nowrap justify-between gap-2 overflow-hidden'
                      : 'min-w-0 flex-nowrap justify-between gap-1 overflow-hidden'
                    : 'min-w-0 flex-nowrap justify-between gap-2 overflow-hidden',
              )}
            >
              <div
                data-composer-left-controls=""
                className={cn(
                  useNarrowToolbar
                    ? 'flex min-w-min shrink items-center gap-1'
                    : effectiveCompactToolbar
                      ? isCreateAgentVariant
                        ? 'flex min-w-min shrink items-center gap-2'
                        : 'flex min-w-min shrink items-center gap-1'
                      : 'flex min-w-min shrink items-center gap-2',
                  // 子控件可以收缩文字，但左组不能小于它们的最小宽度之和，否则会与右组重叠。
                )}
              >
                {localAttachmentPickerEnabled && (
                  <input
                    ref={suggestionFileInputRef}
                    type="file"
                    multiple
                    disabled={composerMutationLocked}
                    className="hidden"
                    onChange={(event) => {
                      const files = Array.from(event.currentTarget.files ?? []);
                      event.currentTarget.value = '';
                      if (files.length > 0) void addFiles(files);
                    }}
                  />
                )}
                {/* 「+」只负责合成打开统一建议面板；内容与输入 @ 完全共用。 */}
                <ExtraDirsButton
                  extraDirsCount={
                    countUserExtraDirs(extraDirs ?? []) + countUserExtraDirs(writableDirs ?? [])
                  }
                  hasReferenceDirs={
                    !settingsLocked &&
                    (onExtraDirsChange !== undefined || onWritableDirsChange !== undefined)
                  }
                  open={syntheticAtOpen}
                  onOpenChange={handleComposerSuggestionOpenChange}
                  panel={
                    addDirViewOpen && !settingsLocked ? (
                      <AddDirectoryPanel
                        addedDirs={[...(extraDirs ?? []), ...(writableDirs ?? [])]}
                        workingDir={workingDir}
                        onBack={() => setAddDirViewOpen(false)}
                        onSelectRecent={handleAddRecentDir}
                        onBrowse={handleBrowseExtraDir}
                      />
                    ) : (
                      <AtMentionPanel
                        embedded
                        searchValue={atPanelSearch}
                        onSearchChange={setAtPanelSearch}
                        query={atQuery}
                        state={atState}
                        entries={filteredAt}
                        focusedIndex={atFocus}
                        onFocusedIndexChange={setAtFocus}
                        onSelect={handleComposerSuggestionSelect}
                        onClose={closeComposerSuggestionPanel}
                        onRetry={() => runAtScan(atQuery)}
                        referenceDirs={
                          !settingsLocked && onExtraDirsChange
                            ? {
                                dirs: extraDirs ?? [],
                                onRemove: (path) => {
                                  void onExtraDirsChange(
                                    (extraDirs ?? []).filter((item) => item !== path),
                                  );
                                },
                              }
                            : null
                        }
                        writableDirs={
                          !settingsLocked && onWritableDirsChange
                            ? {
                                dirs: writableDirs ?? [],
                                onRemove: (path) => {
                                  if (onWritableDirRemove) {
                                    void onWritableDirRemove(path);
                                  } else {
                                    void onWritableDirsChange(
                                      (writableDirs ?? []).filter((item) => item !== path),
                                    );
                                  }
                                },
                              }
                            : null
                        }
                        maxHeight={paletteMaxHeight}
                      />
                    )
                  }
                  maxContentHeight={paletteMaxHeight}
                  disabled={composerMutationLocked}
                  dense={effectiveDenseToolbar}
                  visualVariant={isCreateAgentVariant ? 'create-agent' : 'default'}
                />
                {/* 裸图标没有外圈，任务内向加号靠近 4px 作视觉间距补偿。 */}
                <div className={cn('min-w-0 shrink', sessionId && '-ml-1')}>
                  <PermissionSelector
                    footer={sessionId && !getSessionDeviceId(sessionId) && !deviceLinkDeviceId && !sharedGuest ? <PluginWriteAccessRecovery key={sessionId} sessionId={sessionId} onGranted={onPermissionModeDidChange} /> : undefined}
                    permissionMode={activePermissionMode}
                    onPermissionModeChange={handlePermissionModeChange}
                    vendorKey={vendorKey}
                    {...(pluginEnginePermissionModes ? { pluginEngineModes: pluginEnginePermissionModes } : {})}
                    deviceId={deviceLinkDeviceId ?? undefined}
                    disabled={permissionControlsDisabled}
                    shortcut={
                      !isCreateAgentVariant && !permissionControlsDisabled
                        ? cyclePermissionShortcut || undefined
                        : undefined
                    }
                    dense={effectiveDenseToolbar}
                    iconOnly={Boolean(sessionId) || useUltraCompactToolbar}
                    visualVariant={isCreateAgentVariant ? 'create-agent' : 'default'}
                  />
                </div>
                {pluginUiCandidates.inlineToolbar && (
                  <PluginUiSlot position="composer.toolbar" toolbarGroup="inline" sessionId={sessionId} />
                )}
                {useNarrowToolbar && !useCompactMiddleToolbar && <>{middleToolbarSlot}</>}
              </div>
              {hasPluginToolbar && (
                // Keep a scrollable share for actual controls, without reserving a fixed
                // minimum for remote tasks or plugins that hide all their contributions.
                <div
                  className={cn('mx-1 w-max min-w-0 shrink-0 overflow-x-auto [&:has([data-plugin-composer-toolbar]:empty)]:hidden',
                    allowToolbarWrap ? 'max-w-[60%]' : useNarrowToolbar ? 'max-w-[33%]' : 'max-w-[50%]')}
                  onFocus={(event) => {
                    if (event.target instanceof HTMLElement) {
                      event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                    }
                  }}
                >
                  <div className="w-max">
                    <PluginUiSlot position="composer.toolbar" toolbarGroup="legacy" sessionId={sessionId} />
                  </div>
                </div>
              )}
              <div
                className={cn(
                  allowToolbarWrap
                    ? cn('flex max-w-full flex-1 flex-wrap items-center justify-end gap-1',
                        hasPluginToolbar ? 'min-w-min' : 'min-w-0')
                    : useNarrowToolbar
                    ? 'flex min-w-0 shrink items-center justify-end gap-1'
                    : effectiveCompactToolbar
                      ? isCreateAgentVariant
                        ? 'flex min-w-0 shrink items-center justify-end gap-2'
                        : 'flex min-w-0 shrink items-center justify-end gap-1'
                      : 'flex min-w-0 shrink items-center justify-end gap-2',
                )}
              >
                {(!useNarrowToolbar || useCompactMiddleToolbar) &&
                  (useCompactMiddleToolbar ? (
                    (compactMiddleToolbarSlot ?? <>{middleToolbarSlot}</>)
                  ) : (
                    <>{middleToolbarSlot}</>
                  ))}
                {/* 伙伴的模型链在设置中统一管理，并由宿主自动 fallback。对话输入框不再
                    暴露单次任务的模型切换，避免会话态覆盖伙伴长期配置。 */}
                {!hideRuntimeControls ? (
                <div
                  data-session-model-slot={sessionId ? '' : undefined}
                  // Reserve space while the model is unknown, keeping the toolbar height and
                  // right-aligned actions stable. Once ready, the model takes its natural width
                  // and shrinks only when its neighbours need the space. With plugins, the
                  // width bounds the group's intrinsic minimum while flex can still grow it.
                  className={cn(
                    'min-w-[72px] max-w-full', sessionId && 'h-[30px]',
                    allowToolbarWrap ? 'flex-[1_1_72px]' : 'shrink',
                    allowToolbarWrap && hasPluginToolbar && 'w-[72px]',
                    sessionId && sessionModelLoading && 'w-[148px]',
                  )}
                >
                  {!sessionModelLoading && <ModelSelector
                    purpose="chat"
                    draftModelPending={draftModelPending}
                    changeCue={modelChangeCue}
                    openRequest={modelPickerRequest}
                    toggleRequest={shortcutModelPickerToggleRequest}
                    shortcut={
                      ownsHardwareComposerActions && !isCreateAgentVariant
                        ? openModelPickerShortcut || undefined
                        : undefined
                    }
                    onOpenRequestConsumed={onModelPickerRequestConsumed}
                    sshCodex={sshCodexCatalog}
                    // 选中态一律是会话 / 草稿持有的 **wire model id**(sessions.model 或
                    // lastByVendor.model)。面板行的归一化 id 只活在面板内部 —— 从这里递进去
                    // 会让"当前选中的那一行"在合并行上错位,也会把归一化 id 顺着
                    // onProviderChange 漏回会话。
                    modelId={activeModel}
                    effort={activeEffort}
                    onModelChange={handleModelChange}
                    onEffortChange={handleEffortChange}
                    // 胶囊右侧的强度按钮:新任务草稿与已有任务都给,包括远程控制的任务、Agent 在另一台电脑上的
                    // 任务,以及「下条消息」才生效的切换待定期间(那时调的是待切换目标的强度与速度,
                    // handleEffortChange / handleFastModeChange 会重登记意图)。写入与面板里那一行同一条链路。
                    // 任务归属尚未解析(冷启动)或没有任何已连接来源时不给。
                    showEffortShortcut={deviceLinkDeviceId !== undefined && !noConnectedSource}
                    fastMode={composerSelection.display.fastMode}
                    currentSelection={sessionId && runtimeAgentKind ? composerSelection.current : undefined}
                    onFastModeChange={handleFastModeChange}
                    thinkingEnabled={
                      currentModelAgentKind && effectiveSourceId
                        ? (modelMemory?.getThinking?.(
                            currentModelAgentKind,
                            effectiveSourceId,
                            activeModel,
                          ) ??
                          (!deviceLinkDeviceId
                            ? getProviderModelThinking(
                                currentModelAgentKind,
                                effectiveSourceId,
                                activeModel,
                              )
                            : undefined) ??
                          true)
                        : true
                    }
                    onThinkingChange={async (enabled) => {
                      if (settingsLocked) return false;
                      // Apply to the runtime (or the next-message intent) before
                      // confirming the preference. A rejected write must leave
                      // the visible switch and its remembered value unchanged.
                      if (sessionId) {
                        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId));
                        if (intent) {
                          const applied = await performAgentSwitch(intent.target, intent.model, intent.providerId, {
                            ...(intent.effort ? { effort: intent.effort as Effort } : {}),
                            fastMode: intent.fastMode,
                            thinking: enabled,
                            axesOnly: true,
                          });
                          if (!applied) return false;
                        } else {
                          const api = deviceLinkDeviceId
                            ? makerApiForDevice(deviceLinkDeviceId)
                            : window.electronAPI.maker;
                          await api.setThinkingEnabled(sessionId, enabled);
                        }
                        if (!isSessionScopeCurrent(sessionId, currentSessionIdRef.current)) return false;
                      }
                      if (currentModelAgentKind && effectiveSourceId) {
                        if (modelMemory?.setThinking) {
                          modelMemory.setThinking(
                            currentModelAgentKind,
                            effectiveSourceId,
                            activeModel,
                            enabled,
                          );
                        } else if (!deviceLinkDeviceId && !sshCodexHostId) {
                          setProviderModelThinking(
                            currentModelAgentKind,
                            effectiveSourceId,
                            activeModel,
                            enabled,
                          );
                        }
                      }
                    }}
                    modelMemory={modelMemory}
                    vendorKey={
                      runtimeAgentKind === 'codex'
                        ? 'codex'
                        : runtimeAgentKind === 'pi'
                          ? 'pi'
                          : runtimeAgentKind === 'claude-code'
                            ? 'cc'
                            : vendorKey
                    }
                    // 稳态只接受父层已加载的 session/runtime 身份；intent 存在时则明确标成
                    // “下条消息”的目标。这样冷启动不猜 Claude Code，切换失败保留 intent
                    // 供重试时也不会长期隐藏身份或把目标冒充为当前 Agent。
                    agentIdentity={
                      sessionId
                        ? composerAgentIdentity
                        : undefined
                    }
                    selectionPreparation={storedAgentSwitchIntent ? storedAgentSwitchIntent.preparation ?? 'pending' : undefined}
                    optimisticModelSelection={remoteSwitchInFlight && pendingRemoteSwitch?.directModelPick === true}
                    // 统一模型选择器(M5 新会话 / M6 会话内)。composer 是它的两个真实入口;
                    // 其余 7 个消费者(scheduler / IM / Hook / Subagent / Worker /
                    // GhostErrand / 设置)本版一律不开。
                    // pill 形态(model-selector-unified §1.1):不写 harness 名字,改成
                    // 「模型名 + 引擎小标 + 思考深度」。会话内取已确认 / 意图中的引擎
                    // (agentIdentity 同一口径:身份没加载完就不画,不拿 vendorKey 的
                    // Claude Code 回退冒充);草稿直接取当前引擎。
                    engineMarkVendor={unifiedPanelActive ? composerEngineMarkVendor : null}
                    unifiedPanel={unifiedPanelActive}
                    // 「最近使用」只记**对话**入口(新任务草稿 / 会话内,本组件就是这两个),且
                    // 远程不记:被控端目录的模型写进本机列表只会得到一行永远不可路由的记录。
                    // deviceLinkDeviceId 为 undefined = 归属尚未解析(冷启动) —— 宁可这一帧
                    // 不记,也不把远程选择写成本地记录。
                    recordRecentUsage={!remoteHostId && deviceLinkDeviceId === null}
                    // 统一面板底栏的快速配置(Harness · 推理强度 · 速度);远程控制时左侧写那台电脑的名字。
                    {...(unifiedPanelActive
                      ? {
                          quickConfig: {
                            device: deviceLinkDeviceId
                              ? { deviceId: deviceLinkDeviceId, name: deviceLinkDeviceName }
                              : null,
                          },
                        }
                      : {})}
                    // 联合列表只列**运行时已注册**的引擎(撤掉 AgentSelect 后接住它的
                    // hiddenVendors 门禁);未加载时不传 = 不隐藏任何引擎。会话内没有
                    // 跨引擎切换事务可走时锁定当前引擎(见 inSessionEngineLocked)。
                    unifiedAgents={effectiveUnifiedAgents}
                    // 会话内:同引擎过滤 + 跨引擎走 performAgentSwitch(见 sessionEngineFilter)。
                    sessionEngineFilter={sessionEngineFilter}
                    // 新会话:选中直通,引擎跟着模型一起落进草稿(见 handleUnifiedDraftSelect)。
                    onUnifiedSelect={
                      !sessionId && unifiedPanelActive && onUnifiedDraftSelect
                        ? handleUnifiedDraftSelect
                        : undefined
                    }
                    {...(!sessionId && unifiedPanelActive && pluginModels ? { pluginModels } : {})}
                    {...(unifiedPanelActive && modelGroups ? { modelGroups } : {})}
                    readModelGroupDevices={unifiedPanelActive ? readModelGroupDevices : undefined}
                    // 已建普通任务也能换到 / 换出任务所属电脑的插件引擎。
                    {...(unifiedPanelActive && pluginEngines && (!sessionId || sessionAgentSwitchSupported)
                      ? { pluginEngines } : {})}
                    // 插件引擎任务待切到内置引擎时，trigger 按内置引擎的「下条：」显示。
                    {...(pluginEngineSession && !agentSwitchIntent ? { pluginEngineSession } : {})}
                    {...(pluginEnginePending ? { pluginEnginePending } : {})}
                    // 草稿取调用方持有的锚点,会话取本组件的内存态(见 effectiveSelectedFavoriteUid)。
                    selectedFavoriteUid={effectiveSelectedFavoriteUid}
                    // 会话内同引擎选中一行后回传该行的收藏锚点(跨引擎那一路在
                    // sessionEngineFilter.onCrossEngineSelect 里按事务真实结果自行记录)。
                    onSessionFavoriteAnchorChange={
                      sessionId && unifiedPanelActive ? setSessionFavoriteAnchor : undefined
                    }
                    // session-agent-switch:已建会话提供显式两步引擎切换(列表顶部
                    // Claude/Codex 分段,先选 Agent 再选模型)。device-link 远程会话同样
                    // 支持(隧道到被控端执行,与手机端同一套 channel),入口按被控端能力位
                    // 门控。草稿(无 sessionId)与 SSH 远程会话仍不传。
                    //
                    // 统一面板下**刻意不传**:那两步分段已被「同引擎默认 + 显式跨引擎入口 +
                    // 行浮层引擎胶囊」完整取代(见 ModelSelectorContentProps.sessionEngineFilter
                    // 的 prop 说明),两者同时传会得到一个永远不渲染的分段。
                    agentSwitch={
                      !unifiedPanelActive &&
                      sessionId &&
                      vendorKey &&
                      !remoteHostId &&
                      sessionAgentSwitchSupported
                        ? {
                            currentVendor: vendorKey,
                            onSwitch: performAgentSwitch,
                          }
                        : undefined
                    }
                    deviceId={catalogDeviceId}
                    // 远程 Agent:面板同时列出其他电脑上的供应商。草稿选中即换 Agent 落点;已建任务
                    // 选中另一台电脑的模型 = 把 Agent 挪过去(下一条消息生效)。
                    remoteAgent={remoteAgentOptions && unifiedPanelActive && onUnifiedDraftSelect
                      ? remoteAgentOptions
                      : sessionRemoteAgentOptions && unifiedPanelActive
                        ? sessionRemoteAgentOptions
                        : undefined}
                    // Agent 在另一台电脑运行(草稿或已建任务;意图期按下一条消息时的位置):
                    // trigger 用带信号波纹的远程 Logo。
                    agentDevice={
                      effectiveAgentDeviceId
                        ? {
                            deviceId: effectiveAgentDeviceId,
                            name:
                              remoteAgentDevices?.find(
                                (device) => device.deviceId === effectiveAgentDeviceId,
                              )?.name ??
                              (effectiveAgentDeviceId === agentDeviceId ? agentDeviceName : null),
                          }
                        : null
                    }
                    // SSH 远程会话隐藏订阅直连模型(chatgpt/ / xai/):bridge 只挂在本地 compat-proxy,
                    // 远程模式走 remoteEndpoint 不经翻译,选了必失败。
                    excludeSubscriptionDirect={!!remoteHostId}
                    // 同理隐藏 openai-chat 桥接的 Codex 供应商(DeepSeek / Kimi / GLM 等):
                    // Responses→Chat 桥只挂在本地 codex-proxy,SSH 远程走 daemon 不经它。
                    excludeChatBridgedCodex={!!remoteHostId}
                    dense={effectiveDenseToolbar}
                    // 意图期与 activeModel 同一份目标快照(null = 跟随目标引擎默认路由);
                    // 无意图才回到会话 runtime 的 selectedProviderId。
                    currentProviderId={activeProviderId}
                    sourceDisconnected={selectedSourceDisconnected}
                    draftModelWarning={draftModelUnavailable ? draftModelStatus : null}
                    // Only the untouched saved selection follows the host's silent switch; a new
                    // pick goes through the ordinary source checks.
                    silentSwitchTarget={canAttemptBaselineRecovery ? silentSwitchTarget : undefined}
                    preserveDraftModel={preserveDraftModel}
                    // 与上面 providers 同一份任务视图：账号被拆出后原来源在这个任务里按账号所在的供应商显示。
                    {...(taskSourceProvider ? { taskSourceProvider } : {})}
                    // 断开来源回落到默认来源后,面板会高亮同模型的回落行;点击该行必须重新
                    // 发出来源选择,把显示中的默认来源钉回会话的显式来源。
                    reselectEmitsChange={selectedSourceDisconnected || draftModelUnavailable || storedAgentSwitchIntent?.preparation === 'failed'}
                    // 已建会话按实际路由口径解析当前来源(含停用拷贝,跟真实扣费路由);
                    // 草稿是新路由选择,保持准入口径(PR #744 review 第十轮)。
                    actualRoute={!!sessionId}
                    subscriptionTaskId={sessionId ?? undefined}
                    // 有过 Agent 回复 = 供应商组已为这个任务选好电脑,组那一项的用量按那台显示。
                    taskStarted={taskStarted}
                    onProviderChange={(providerId, modelId, effort, fast) =>
                      handleProviderChange(providerId, modelId, effort, undefined, fast)
                    }
                    onNavigateToProviders={handleNavigateToProviders}
                    onReconnectSource={handleReconnectSource}
                    switching={remoteSwitchInFlight}
                    switchWaitingForCompaction={manualCompacting && agentSwitchInFlight}
                    disabled={
                      runtimeControlsDisabled || settingsLocked || agentSendDispatchInFlight || agentSwitchInFlight
                    }
                    visualVariant={isCreateAgentVariant ? 'create-agent' : 'default'}
                    compactToolbar={useNarrowToolbar}
                    ultraCompactToolbar={useUltraCompactToolbar}
                    composerRef={mergedCardRef}
                    // composer 工具条(含新建对话框 create-agent)统一走脱身上浮 morph;
                    // settings/CreateWorker 不传该 prop → Radix 回退,不 morph。
                    useMorphPopover
                    restoreFocusTarget={composerSuggestionFocusTarget}
                  />}
                </div>
                ) : null}
                <div
                  className={
                    useNarrowToolbar
                      ? 'flex shrink-0 items-center gap-1'
                      : 'flex items-center gap-2'
                  }
                >
                  {vimModeEnabled && composerVimState.mode === 'normal' && (
                    <Badge
                      tone="accent"
                      size="xs"
                      mono
                      data-testid="composer-vim-mode-badge"
                      aria-live="polite"
                    >
                      {composerVimState.pendingKeys
                        ? `${t('newChat.vim.normalBadge')} ${composerVimState.pendingKeys}`
                        : t('newChat.vim.normalBadge')}
                    </Badge>
                  )}
                  {/* 次槽 Stop 必须在语音按钮左边 —— 见 showSecondaryStop 定义处的
                 双槽语义与"语音按钮位置守恒"说明, 不要挪到语音与 Send 之间。 */}
                  {showSecondaryStop && (
                    <span
                      className="composer-send-slot"
                      style={{ '--composer-actions-gap': useNarrowToolbar ? '4px' : '8px' } as CSSProperties}
                    >
                      <SendButton
                        disabled={false}
                        onClick={handleStop}
                        isStreaming
                        visualVariant={isCreateAgentVariant ? 'create-agent' : 'default'}
                      />
                    </span>
                  )}
                  {queueEditActive && (
                    <Tip text={t('newChat.pendingQueue.editCancelAria')} side="top">
                      <button
                        type="button"
                        onClick={onQueueEditCancel}
                        disabled={sendDispatchInFlight}
                        className={cn(
                          'flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full',
                          'border border-[var(--border-default)] bg-[var(--composer-pill-bg)] text-[var(--composer-pill-icon)]',
                          'transition-colors hover:bg-[var(--model-trigger-hover)] focus-visible:outline-none',
                          'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                          'disabled:cursor-wait disabled:opacity-40',
                        )}
                        aria-label={t('newChat.pendingQueue.editCancelAria')}
                      >
                        <X size={15} strokeWidth={2} aria-hidden />
                      </button>
                    </Tip>
                  )}
                  {!queueEditActive && (
                    <VoiceInputButton
                      samplesRef={recordingSamplesRef}
                      state={voiceBusyOnCurrentComposer ? voiceInput.state : 'idle'}
                      // The surrounding controls stay locked during voice input, but
                      // this control must remain enabled so the recording can stop.
                      disabled={
                        composerEditorLocked ||
                        !editor ||
                        (voiceInput.isBusy && !voiceBusyOnCurrentComposer)
                      }
                      shortcutLabel={voiceInputShortcutLabel}
                      onStart={handleVoiceInputStart}
                      onHoldChange={setVoiceButtonHolding}
                      emptyComposer={voiceHintEmpty}
                      onStop={handleVoiceInputPlainStop}
                      onStopAndSend={handleDefaultSend}
                      sendTargetRef={sendButtonRef}
                      canReleaseToSend={canReleaseVoiceToSend}
                      releaseToSendActive={voiceReleaseToSendActive}
                      onReleaseToSendChange={setVoiceReleaseToSendActive}
                      className={
                        isCreateAgentVariant && !useNarrowToolbar ? 'ml-1.5' : undefined
                      }
                    />
                  )}
                  {/* mousedown 吃掉默认行为:否则点发送会把焦点从 contenteditable
                      挪到 button 上,发完光标就没了(接着打字要先点回输入框),
                      推荐提示词的 Tab 也会因为编辑器失焦而落到原生焦点导航上。
                      只压默认的「点击聚焦」,click 照常触发,键盘 Tab 聚焦不受影响。 */}
                  <span
                    ref={sendButtonRef}
                    className="inline-flex rounded-full"
                    onMouseDown={(event) => {
                      // 只在编辑器已聚焦时压默认聚焦:点发送会先把焦点从
                      // contenteditable 挪到 button 上,发完光标就没了;
                      // 编辑器未聚焦时保留按钮正常聚焦行为(可访问性)。
                      if (editor?.isFocused) event.preventDefault();
                    }}
                  >
                    {/* One persistent Tip + SendButton for send, stop and call: swapping the
                        tree remounts the button, which drops focus and the send / stop /
                        settle motion (DESIGN.md §14.4「Desktop composer send / stop」). */}
                    <SendDeliveryTip
                      enabled={deliveryChoiceAvailable}
                      disabledMode={modeBlocked('steer') ? 'steer' : undefined}
                      defaultMode={runningDeliveryMode}
                      modifierSendsAlternate={modifierSendsAlternate}
                      defaultSendsWithEnter={
                        composerSendShortcutPreference === 'enter' ||
                        (composerSendShortcutPreference === 'smart' && !smartDraftMultiline)
                      }
                      platform={window.electronAPI?.platform}
                      onSend={(mode) => void handleClickSend(mode)}
                      onDefaultChange={setFollowUpBehavior}
                      onAlternatePreviewChange={setAlternateSendPreview}
                    >
                      <Tip
                        text={
                          mainSlotIsStop
                            ? t('newChat.sendButton.stop')
                            : mainSlotIsVoice
                            ? (voiceConversationDisabledReason ?? t('bots.voiceMode.startConversation'))
                            : queueEditActive
                            ? t('newChat.pendingQueue.editSaveAria')
                            : voiceReleaseToSendActive
                            ? t('newChat.chatInput.voiceInput.releaseToSend')
                            : voiceInput.isListening && !sendButtonDisabled
                              ? `${t('newChat.chatInput.voiceInput.finishAndSend')} · ${composerSendShortcutLabel}`
                              : deliveryChoiceContext
                                ? `${t(`newChat.sendButton.${runningDeliveryMode}`)} · ${composerSendShortcutLabel}`
                                : !sendButtonDisabled
                                  ? composerSendShortcutPreference === 'modifier-enter'
                                    ? t('settings.composer.sendShortcut.hintModifierEnter', {
                                        shortcut: composerSendShortcutLabel,
                                      })
                                    : composerSendShortcutPreference === 'smart'
                                      ? t('settings.composer.sendShortcut.hintSmart', {
                                          shortcut: getComposerModifierShortcutLabel(
                                            window.electronAPI?.platform,
                                          ),
                                        })
                                      : t('settings.composer.sendShortcut.hint')
                                  : selectedSourceDisconnected && modeBlocked(defaultDeliveryMode)
                                    ? t('newChat.sourceDisconnected.sendBlocked')
                                    // Keep Tip mounted while the action is disabled: removing it
                                    // remounts the button, losing focus and motion.
                                    : draftModelStatus ?? t('newChat.sendButton.send')
                        }
                        side="top"
                        forceOpen={voiceReleaseToSendActive}
                        // 两种发法可选时由 SendDeliveryTip 接手,这条纯文本提示不再弹出。
                        controlledOpen={deliveryChoiceAvailable ? false : undefined}
                      >
                        {/* Tip 的 trigger 放在稳定 wrapper 上，而不是 button 本身。
                            disabled button 不会可靠地产生 hover/focus 事件；曾经因此让
                            running 时“排队/快捷键插话”提示完全不出现。 */}
                        <span className="inline-flex rounded-full">
                          <SendButton
                            ref={voiceConversationButtonRef}
                            companionVoice={Boolean(onStartVoiceConversation)}
                            isStreaming={mainSlotIsStop}
                            disabled={
                              mainSlotIsStop
                                ? false
                                : mainSlotIsVoice
                                ? voiceConversationDisabled || composerEditorLocked || !editor || voiceInput.isBusy
                                : sendButtonDisabled && !deliveryChoiceAvailable
                            }
                            highlighted={!mainSlotIsStop && voiceReleaseToSendActive}
                            action={queueEditActive ? 'save' : mainSlotIsVoice ? 'voice' : 'send'}
                            visualVariant={isCreateAgentVariant ? 'create-agent' : 'default'}
                            ariaLabel={
                              mainSlotIsStop
                                ? undefined
                                : mainSlotIsVoice
                                ? t('bots.voiceMode.startConversation')
                                : queueEditActive
                                ? t('newChat.pendingQueue.editSaveAria')
                                : deliveryChoiceContext
                                  ? t(`newChat.sendButton.${runningDeliveryMode}`)
                                  : [t('newChat.sendButton.send'), draftModelStatus].filter(Boolean).join(' · ')
                            }
                            alternateGlyph={
                              deliveryChoiceAvailable && alternateSendPreview ? alternateDeliveryMode : null
                            }
                            onClick={(event) => {
                              if (mainSlotIsStop) handleStop();
                              else if (mainSlotIsVoice) onStartVoiceConversation?.();
                              else if (
                                deliveryChoiceAvailable &&
                                modifierSendsAlternate &&
                                hasComposerModifier(event, window.electronAPI?.platform)
                              ) {
                                if (!modeBlocked(alternateDeliveryMode)) void handleClickSend(alternateDeliveryMode);
                              } else if (!sendButtonDisabled) void handleDefaultSend();
                            }}
                          />
                        </span>
                      </Tip>
                    </SendDeliveryTip>
                  </span>
                </div>
              </div>
            </div>
          </ComposerCard>
        </ComposerCard>

        {/* Palette host — tracks mouseover to prevent blur-close races.
           Palettes use `absolute bottom-full` referencing the palette anchor
           layer above, so they appear flush above the ENTIRE ChatInputBox —
           pending-queue panel included — matching the design spec
           (command-palette.pen: Slash Popover Wrap bottom ≈ ChatInputBox top). */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: hover tracking prevents palette blur-close races; rows remain keyboard reachable. */}
        <div
          onMouseEnter={() => setPalettePanelHover(true)}
          onMouseLeave={() => setPalettePanelHover(false)}
        >
          {/* Slash palette */}
          {slashOpen && trigger.kind === 'slash' && (
            <SlashCommandPalette
              query={trigger.query}
              commands={paletteCommands}
              additionalCommands={pluginSlashCommands}
              showBuddyNewHint={showBuddyNewHint && trigger.sigil === '/' && trigger.query === 'new'}
              buddy={slashPaletteBuddy}
              focusedIndex={slashFocus}
              onFocusedIndexChange={setSlashFocus}
              onSelect={(cmd) => insertSlashCommand(cmd)}
              allowProjectSkillDetails={!!sessionId}
              onOpenSkillDetails={!isRemoteSession && !deviceLinkDeviceId ? (cmd) => {
                if (cmd.kind !== 'agent-skill' || cmd.source !== 'skill' || !cmd.path || cmd.origin === 'package') return;
                if (!sessionId && cmd.scope !== 'global' && cmd.scope !== 'user') return;
                draftSaveSchedulerRef.current?.flush();
                navigate(buildLocalSkillPathRoute(cmd.path, { scope: cmd.scope, workingDir }), { state: { resetHistory: true } });
              } : undefined}
              onClose={() => {
                if (trigger.kind === 'slash') setSuppressedSlashAt(trigger.from);
              }}
              onTooltipHoverChange={setPaletteTooltipHover}
              maxHeight={paletteMaxHeight}
            />
          )}

          {/* At-mention panel */}
          {typedAtOpen && effectiveAt && (
            <AtMentionPanel
              query={atQuery}
              state={atState}
              entries={filteredAt}
              focusedIndex={atFocus}
              onFocusedIndexChange={setAtFocus}
              onSelect={handleComposerSuggestionSelect}
              onClose={closeAtPanel}
              onRetry={() => runAtScan(atQuery)}
              referenceDirs={
                onExtraDirsChange
                  ? {
                      dirs: extraDirs ?? [],
                      onRemove: (path) => {
                        void onExtraDirsChange((extraDirs ?? []).filter((item) => item !== path));
                      },
                    }
                  : null
              }
              writableDirs={
                onWritableDirsChange
                  ? {
                      dirs: writableDirs ?? [],
                      onRemove: (path) => {
                        if (onWritableDirRemove) {
                          void onWritableDirRemove(path);
                        } else {
                          void onWritableDirsChange(
                            (writableDirs ?? []).filter((item) => item !== path),
                          );
                        }
                      },
                    }
                  : null
              }
              maxHeight={paletteMaxHeight}
            />
          )}
        </div>
      </div>

      {composerActionSessionId !== null && (pluginUiCandidates.header || pluginUiCandidates.inlineToolbar) && <PluginUiComposerActionStatus />}
      {/* 长文本粘贴 chip 的编辑弹窗(editorProps.handleClickOn 打开)。 */}
      {pastedTextEditTarget != null && (
        <ToolPayloadLightbox
          payload={{
            kind: 'text',
            title: t('newChat.pastedText.editTitle'),
            text: pastedTextEditTarget.originalText,
          }}
          textEdit={{
            cancelLabel: t('newChat.pastedText.cancelEdit'),
            saveLabel: t('newChat.pastedText.saveEdit'),
            onSave: handleSavePastedText,
          }}
          onClose={handleClosePastedTextEdit}
        />
      )}

      {/* Select Folder row — folder chip 默认显示，可被 leftOfFolderPicker 注入的 toolbar 替代。
          showFolderPicker=false + leftOfFolderPicker 提供独立 toolbar 时，本行只渲染 toolbar（不显示 folder chip）
          delayed-create:sessionId=undefined 也要显示(NewMakerDraftRoute 走 transient 模式),
          handleFolderSelect 的 sessionService.update 内部已用 sessionId guard。 */}
      {(showFolderPicker || leftOfFolderPicker) && (
        <div className="flex w-full items-end justify-end gap-2">
          {leftOfFolderPicker}
          {showFolderPicker && (
            <FolderPickerPopover
              open={folderOpen}
              onOpenChange={setFolderOpen}
              onSelect={handleFolderSelect}
            >
              <Tip text={workingDir ?? null} mono side="top">
                <button
                  type="button"
                  className={cn(
                    'flex h-[46px] items-center gap-2.5 rounded-full',
                    'border px-5',
                    'bg-[var(--folder-btn-bg)]',
                    'border-[var(--folder-btn-border)]',
                    'transition-colors',
                    'hover:bg-[var(--folder-item-hover)]',
                    'focus-visible:outline-none',
                  )}
                  aria-label={t('newChat.folderPicker.selectFolder')}
                >
                  <Folder size={18} className="shrink-0 text-[var(--folder-btn-icon)]" />
                  <span className="text-15 font-normal text-[var(--folder-btn-text)]">
                    {folderBasename ?? t('newChat.folderPicker.selectFolder')}
                  </span>
                </button>
              </Tip>
            </FolderPickerPopover>
          )}
        </div>
      )}
    </div>
  </PluginUiComposerActionScope>;
}
