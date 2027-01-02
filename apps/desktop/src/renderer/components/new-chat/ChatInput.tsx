import type { TurnStopTrigger } from '@cindy/maker-shared/turn-end';
import { isWindowSlashCommand } from '@/../shared/windowSlashCommands';
import '@/styles/chatContentDirection.css';
import { TaskPetInput } from '@/cindy-brain/ComposerPetSlot';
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
import { isScopedPeer, isSharedTaskPeer, readProviderShareGroupSize } from '@cindy/device-link';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { resolveRemoteContextWindow } from '../../../shared/sessionContextWindow';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget';
import { useNavigate } from 'react-router-dom';
import { buildLocalSkillPathRoute } from '@/features/skillhub/lib/localRoutes';
import { Folder, ImageIcon, MessageSquarePlus, TriangleAlert, X } from 'lucide-react';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import { CINDY_MAKE_ENABLED } from '@cindy/maker-shared/cindy-make-feature';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { requiresFullAccessConfirmation } from '@cindy/maker-shared/permission-mode';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { isAnnotationBurnInError } from '@/lib/annotationBurnIn';
import { AttachmentRejectionStrip, ThumbnailStrip } from './ComposerAttachments';
import { ComposerCard, COMPOSER_CONTENT_CLASS } from './ComposerCard';
import { ComposerFolderTransfers, useComposerFolderTransfers } from './ComposerFolderTransfers';
import type { PendingFolder, UseAttachmentsReturn } from '@/hooks/useAttachments';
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
  handleComposerTextPaste,
  hasTrailingPlainListParagraph,
  isSelectionInListOrCodeBlock,
  promoteTrailingPlainListParagraph,
} from './ComposerListNodes';
import { dispatchPastedTablePaste, pastedTableToMarkdown } from './pastedTableMarkdown';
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
import { ComposerEscapePassthrough } from './composerEscape';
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
  getEditedSlashCommandEnd,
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
const EMPTY_AT_STATE: AtPanelState = { kind: 'ready', items: [], truncated: false };
let activePermissionShortcutToastId: string | null = null;

import { cn } from '@/lib/utils';
import { clearComposerTypingActivity, markComposerTypingActivity } from '@/lib/composerTypingActivity';
import { Spinner } from '@/components/ui/spinner';
import { getToastSnapshot, toast } from '@/lib/toast';
import { modelSwitchErrorText } from '@/utils/modelSwitchError';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { parseAttachmentSourceUnavailable } from '../../../shared/attachmentSafety';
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
  hasBrowserCommentScreenshot,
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
  draftHasContent,
  flushDraft,
  hasDraftAfterPendingSaves,
  getDraft as getComposerDraft,
  hasPendingDraftAttachments,
  getOrCreateRemoteOptimisticTransitionCheckpoint,
  removeRemoteOptimisticDraftFragment,
  type RemoteOptimisticTransitionCheckpoint,
  type BuiltInSkillDraftIntent,
  saveDraft as saveComposerDraft,
  saveComposerTextAfterAsyncTransition,
  moveDraftToSession,
  clearDraft as clearComposerDraft,
  clearComposerVoiceDictation,
  hasComposerVoiceDictation,
  invalidateEditedComposerSuggestion,
  markComposerVoiceDictation,
  restoreRemoteOptimisticDraft,
  setComposerDraftImeComposing,
  subscribeDraft as subscribeComposerDraft,
  registerDraftEditor,
  registerDraftFlush,
  tiptapDocHasContent,
} from '@/lib/composerDraftStore';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  type InitialComposerSubmit,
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
import { PluginComposerSnapshot } from '@/cindy-brain/PluginComposerSnapshot';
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
  registerPendingComposerSend,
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
  runRemoteModelSelection,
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
import { isMovedCodexSubscriptionAccount, useSessionSubscriptionAccount } from './SessionSubscriptionAccount';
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
import { Button } from '@/components/ui/button';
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
import { useGhostRecentUsageIds } from '@/cindy-brain/useGhostRecentUsage';
import { useRemoteComposerGhosts } from '@/cindy-brain/useRemoteComposerGhosts';
import { projectGhostComposerEntries, type GhostCommandSource, type GhostComposerOrderHints } from '../../../shared/ghostComposer';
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
import { projectComposerHistory, type ComposerHistoryProjection } from './composerHistoryProjection';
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
  replacePastedTextChipWithPlainText,
  type PastedTextChipAttrs,
} from './PastedTextChipNode';
import { ComposerClipboardOrigin } from './ComposerClipboardOrigin';
import { QuickStartPillMark } from './QuickStartPillMark';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Selection, TextSelection } from '@tiptap/pm/state';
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
  canReuseSlashCommandRoster,
  completeSlashCommandRosterLoad,
  EMPTY_SLASH_COMMANDS,
  failSlashCommandRosterLoad,
  filterSlashCommands,
  firstAvailableSlashCommandIndex,
  hasAvailableSlashCommand,
  hasUnavailableProjectSkillPreview,
  invalidateSlashCommandCache,
  isSlashCommandUnavailable,
  isDesktopCommandConfirmed,
  isSlashCommandRosterReady,
  loadAllCommands,
  nextAvailableSlashCommandIndex,
  peekCachedCommands,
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
  peekCachedAtBaseScan,
  rememberAtBaseScan,
  resourceSearchKeys,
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
import { getNextPermissionMode, getPermissionModeLabel } from '@/lib/permissionModeCycle';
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
  serializeComposerDocumentPrefix,
  serializeEditorSlice,
  transformComposerCopiedSlice,
  type SerializedComposerContent,
} from './composerContentSerialization';
import {
  normalizeComposerDocumentJSON,
  plainTextToComposerDocument,
} from '@/lib/composerListDocument';
import {
  getCachedCapabilities,
  prefetchDeviceCapabilities,
  useAgentCapabilities,
  type AgentKind,
  type PermissionModeDescriptor,
} from '@/hooks/useAgentCapabilities';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { useConnectedSource } from '@/hooks/useConnectedSource';
import { useProviders } from '@/hooks/useProviders';
import { useSshCodexProviders } from '@/hooks/useSshCodexProviders';
import { mergeSshCodexCatalog, type SshCodexCatalog } from '@/lib/sshCodexCatalog';
import { prefetchDeviceProviders, useDeviceProviders } from '@/hooks/useDeviceProviders';
import {
  canWaitForRemoteModels,
  RemoteModelSendWaitNotice,
  useRemoteModelSendWait,
  type RemoteDraftDefaultsGate,
} from './remoteModelSendWait';
import { chatEligibleSourcesForModel, effectiveSourceIdForModel, remoteInvocationModels } from '@cindy/model-providers';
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
  clearSkipDraftMoveOnStorageKeyChange,
  consumeSkipDraftMoveOnStorageKeyChange,
  getDraft,
  patchVendorPrefs,
  patchVendorPrefsFromTaskModelSwitch,
  patchVendorPrefsPreservingModelChoice,
  setEffortForModel,
  setFastModeForModel,
} from '@/state/newMakerDraft';
import type { MessageDeliveryMode, QueuedMessage } from '@/lib/makerChatStore';
import { relocatedDraftPrefSyncOptions, writeAgentDeviceModelPrefs } from './agentDeviceModelWriteBack';
import {
  builtinAgentSwitchIntent,
  isSameEngineNonPiModelIntent,
  isRemoteOptimisticComposerTransitionActive,
  isRemoteOptimisticDataOwnerBoundaryError,
  isRemoteOptimisticSessionPurgedError,
  makerChatStore,
  pluginEngineAgentSwitchIntent,
} from '@/lib/makerChatStore';
import {
  assessModelSwitchContext,
  MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  shouldBlockLegacyRemotePiModelWindowSwitch,
} from '../../../shared/modelSwitchAssessment';
import type { RecordingSamplesRef } from '@/voice-input/ComposerRecordingBars';
import { VoiceInputButton, VOICE_INPUT_LONG_PRESS_MS } from '@/voice-input/VoiceInputButton';
import { useVoiceMicrophonePermissionPrompt } from '@/voice-input/useVoiceMicrophonePermissionPrompt';
import { useVoiceInput } from '@/voice-input/useVoiceInput';
import {
  clearComposerTypingActive,
  pulseComposerTypingActive,
  setComposerVoiceInputActive,
} from '@/features/bots/companionVoiceActivity';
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
  isVoiceInputShortcutKey,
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
import { resolveOwnComposerHtml } from '@/lib/composerClipboardOrigin';
import { COMPOSER_MENTION_MIME, decodeComposerMentionPayload } from '@/lib/composerMentionDrag';
import { createWorkLouderCodexVoiceGesture } from '@/lib/workLouderCodexVoiceGesture';
import { appendMentionChip } from './mentionChipInsertion';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { readSessionProviderGroup } from '@/features/provider-group/sessionProviderGroup';
import { providersSettingsPath } from '@/features/provider-share/providerShareNavigation';
import { openRemoteDeviceSettings } from '@/features/cc-agent/sidebar/remoteScheduleNavigation';
import { makerApiFor, makerApiForDevice, makerApiForSticky, subscribeRemoteCredentialSwitchOutcome } from '@/lib/makerTransport';
import { readSessionLinkDrop } from '@/lib/sessionLinkDrop';

const log = createLogger('ChatInput');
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

export type SessionModelPick = (pick: {
  agent: AgentKind;
  providerId: string | null;
  modelId: string;
  effort?: Effort;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
}) => Promise<boolean>;

interface ChatInputProps {
  sessionModelPickRef?: { current: SessionModelPick | null };
  modelPickerOnly?: boolean;
  modelPickerRequest?: number;
  onModelPickerRequestConsumed?: (nonce: number) => void;
  onModelPickerIdleClose?: (info?: {
    hasPendingSelection?: boolean;
    requestNonce?: number;
  }) => void;
  onModelPickerSelectionApplied?: (options: {
    requestNonce: number;
    expectedSwitchRevision?: number;
    directSelectionApplied?: boolean;
  }) => void | Promise<void>;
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
      quotesEncoded?: boolean;
      voiceDictation?: boolean;
      agentReferences?: AgentInputReference[];
      pastedTextRanges?: PastedTextRange[];
      slashCommandRanges?: SlashCommandRange[];
      selectedSlashCommand?: UnifiedCommand;
      onAccepted?: () => void;
      onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
      onDeferredAccepted?: () => void;
      onLocalClearResolved?: (localClear: boolean) => void;
      captureReviewAction?: (sourceSessionId: string) => string | null;
      annotationBurnFailure?: 'abort';
    },
  ) => boolean | void | Promise<boolean | void>;
  onComposerTyping?: (leadingSlash?: boolean) => void;
  onComposerVoiceBusyChange?: (busy: boolean) => void;
  onComposerVoiceDetached?: () => (() => void) | undefined;
  sessionId?: string;
  pluginComposerSnapshot?: { subscribers: string; contextTokens: number };
  runtimeAgentKind?: AgentKind | null;
  runtimeEffective?: SessionRuntimeProfileProjection | null;
  runtimePending?: SessionRuntimePendingProjection | null;
  allowBaselineRecovery?: boolean;
  allowManagedSourceSwitch?: boolean;
  silentSwitchTarget?: AgentKind;
  sessionOrcaRole?: string | null;
  readOnlySnapshot?: boolean;
  sessionOrcaRemoteWorker?: boolean;
  initialWorkingDir?: string | null;
  remoteHostId?: string | null;
  sshCodexCatalogOverride?: SshCodexCatalog;
  deviceLinkDeviceId?: string | null;
  deviceLinkDeviceName?: string | null;
  agentDeviceId?: string | null;
  agentDeviceName?: string | null;
  remoteAgentDevices?: readonly { deviceId: string; name: string }[];
  catalogHostDeviceId?: string;
  modelMemoryOverride?: ModelMemoryAccessors;
  initialModel?: string;
  draftModelPending?: boolean;
  remoteDraftDefaults?: RemoteDraftDefaultsGate;
  modelChangeCue?: number;
  initialEffort?: Effort | null;
  baselineEffort?: Effort | null;
  initialProviderId?: string | null;
  initialPermissionMode?: PermissionMode;
  localAppToolPolicy?: import('../../../shared/localAgent').LocalAppToolPolicy | null;
  planModeEnabled?: boolean;
  onPlanModeChange?: (enabled: boolean) => void | Promise<void>;
  pluginSkillSetup?: {
    entries: readonly PluginSkillSetupPaletteEntry[];
    onSelect: (skillName: string) => void;
  };
  fastMode?: boolean | 'ultrafast';
  onFastModeChange?: (enabled: boolean | 'ultrafast', sourceRemoteDeviceId?: string) => void | Promise<void>;
  onWorkingDirChange?: (dir: string | null) => void;
  disabled?: boolean;
  sendBlocked?: boolean;
  draftModelStatus?: string | null;
  draftModelUnavailable?: boolean;
  preserveDraftModel?: boolean;
  settingsLocked?: boolean;
  manualCompacting?: boolean;
  isStreaming?: boolean;
  isAgentBusy?: boolean;
  isSendStarting?: boolean;
  onStop?: (trigger: TurnStopTrigger) => void;
  onBeforeVoiceInputStart?: () => boolean | Promise<boolean>;
  onStartVoiceConversation?: () => void;
  voiceConversationDisabled?: boolean;
  voiceConversationDisabledReason?: string;
  voiceConversationActive?: boolean;
  pendingQueue?: QueuedMessage[];
  queuePaused?: boolean;
  queueHoldPerMessage?: boolean;
  queueEditingClientId?: string | null;
  queueEditSaving?: boolean;
  onQueueEditSubmit?: (
    clientId: string,
    content: SerializedComposerContent,
    files: AttachedFile[],
  ) => Promise<boolean>;
  onQueueEditCancel?: () => void;
  onEditLatestQueuedMessage?: () => boolean;
  onQueueSteer?: (clientId: string) => Promise<boolean>;
  steeringQueueClientIds?: string[];
  messages?: Array<{ role: string; content: string; quotesEncoded?: boolean }>;
  completedReplyRevision?: number | null;
  placeholder?: string;
  previewPrompt?: string | null;
  onMutationLockChange?: (locked: boolean) => void;
  folderPickerOpen?: boolean;
  onFolderPickerOpenChange?: (open: boolean) => void;
  showFolderPicker?: boolean;
  leftOfFolderPicker?: React.ReactNode;
  onModelDidChange?: (newModelId: string) => void;
  onEffortDidChange?: (
    newEffort: Effort,
    sourceSessionId?: string,
    sourceRemoteDeviceId?: string,
  ) => void;
  onPermissionModeDidChange?: (newMode: PermissionMode) => void;
  onProviderDidChange?: (newProviderId: string | null) => void;
  attachmentState: {
    attachments: AttachedFile[];
    pendingFiles?: readonly { id: string; name: string }[];
    pendingImages?: readonly { id: string; name: string }[];
    hasAttachments: boolean;
    addFiles: (fileList: FileList | readonly File[]) => Promise<void>;
    captureFilePicker?: UseAttachmentsReturn['captureFilePicker'];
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
  paletteMaxHeight?: number;
  externalDragOver?: boolean;
  onComposerDropHandled?: () => void;
  vendorKey?: 'cc' | 'codex' | 'pi';
  draftKey?: string;
  disableAutofocus?: boolean;
  focusOnStorageKeyChange?: boolean;
  moveDraftOnStorageKeyChange?: boolean;
  focusRequest?: unknown;
  shortcutFocusKey?: string;
  focusOnOpen?: boolean;
  initialSubmit?: InitialComposerSubmit;
  ownsHardwareComposerActions?: boolean;
  onOpenProjectSettings?: () => void;
  extraDirs?: string[];
  onExtraDirsChange?: (next: string[]) => void | Promise<void>;
  writableDirs?: string[];
  writableGrantScope?: string;
  onWritableDirsChange?: (next: string[]) => void | Promise<void>;
  onWritableDirRemove?: (path: string) => void | Promise<void>;
  onNewGoal?: (initialObjective: string, context?: { hasExcludedAttachments?: boolean }) => void;
  rememberedEffortByModel?: Record<string, Effort>;
  onRememberedEffortChange?: (modelId: string, effort: Effort) => void;
  compactToolbar?: boolean;
  narrowToolbar?: boolean;
  hideRuntimeControls?: boolean;
  showBuddyNewHint?: boolean;
  buddy?: SlashCommandBuddy;
  denseToolbar?: boolean;
  visualVariant?: 'default' | 'create-agent';
  bottomDraft?: boolean;
  middleToolbarSlot?: ReactNode;
  leadTeamEntry?: ReactNode;
  draftTeam?: { label: string; membersLabel?: string; sendLabel: string; notice?: string; onEdit: () => void };
  compactMiddleToolbarSlot?: ReactNode;
  topSlot?: React.ReactNode;
  composerHeaderTarget?: HTMLElement | null;
  collaboration?: CollaborationMenuConfig;
  botMentions?: readonly ComposerBotMention[];
  pluginModels?: PluginModelsPickerProps;
  modelGroups?: ModelGroupsPickerProps;
  readModelGroupDevices?(): void | (() => void);
  pluginEngines?: PluginEnginesPickerProps;
  pluginEngineSession?: PluginEngineSessionPickerProps;
  sharedRemoteModelDisplay?: import('@cindy/maker-shared').SessionRemoteModelDisplay | null;
  onUnifiedDraftSelect?: (selection: {
    vendor: 'cc' | 'codex' | 'pi';
    providerId: string;
    modelId: string;
    effort?: Effort;
    fast: boolean | 'ultrafast';
    favoriteUid: string | null;
    fromRecent?: true;
    resetToRecommended?: true;
    agentDevice?: UnifiedSelectionAgentDevice;
  }) => void;
  selectedFavoriteUid?: string | null;
  awaitingCreation?: boolean;
}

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
  clearEffort: clearProviderModelEffort,
  clearFast: clearProviderModelFast,
};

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
const UNIFIED_AGENT_KINDS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

function agentKindToVendor(kind: AgentKind): 'cc' | 'codex' | 'pi' {
  return kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'cc';
}

function vendorKeyToAgentKind(v?: 'cc' | 'codex' | 'pi'): AgentKind | null {
  if (v === 'cc') return 'claude-code';
  if (v === 'codex') return 'codex';
  if (v === 'pi') return 'pi';
  return null;
}

function scrollCaretIntoView(editor: Editor, position?: number): void {
  if (editor.isDestroyed) return;
  const view = editor.view;
  const scroller = view.dom as HTMLElement;
  if (!scroller) return;
  if (scroller.scrollHeight <= scroller.clientHeight) return;
  try {
    const head = position ?? view.state.selection.head;
    const caret = view.coordsAtPos(head);
    const box = scroller.getBoundingClientRect();
    const PAD = 4;
    if (caret.bottom > box.bottom - PAD) {
      scroller.scrollTop += caret.bottom - (box.bottom - PAD);
    } else if (caret.top < box.top + PAD) {
      scroller.scrollTop -= box.top + PAD - caret.top;
    }
  } catch {
    scroller.scrollTop = scroller.scrollHeight;
  }
}

function scrollVoiceInputDraftEndIntoView(editor: Editor): void {
  if (editor.isDestroyed) return;
  const view = editor.view;
  const scroller = view.dom as HTMLElement;
  if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return;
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

function isEditorEmpty(editor: Editor | null): boolean {
  if (!editor) return true;
  return composerDocIsEmpty(editor.state.doc);
}

function deriveSyntheticAtQuery(editor: Editor, anchor: number, rangeEnd: number): string | null {
  const { state } = editor;
  const { selection, doc } = state;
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
  const text = doc.textBetween(anchor, pos, '￼', '￼');
  if (/[\s￼]/.test(text)) return null;
  return text;
}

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

export function ChatInput({
  sessionModelPickRef,
  modelPickerOnly = false,
  modelPickerRequest,
  onModelPickerRequestConsumed,
  onModelPickerIdleClose,
  onModelPickerSelectionApplied,
  onSend,
  onComposerTyping,
  onComposerVoiceBusyChange,
  onComposerVoiceDetached,
  sessionId,
  pluginComposerSnapshot,
  runtimeAgentKind,
  runtimeEffective,
  runtimePending,
  allowBaselineRecovery = false,
  allowManagedSourceSwitch = false,
  silentSwitchTarget,
  sessionOrcaRole,
  readOnlySnapshot,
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
  remoteDraftDefaults,
  modelChangeCue = 0,
  initialEffort,
  baselineEffort,
  initialProviderId,
  initialPermissionMode,
  localAppToolPolicy,
  planModeEnabled = false,
  onPlanModeChange,
  pluginSkillSetup,
  fastMode = false,
  onFastModeChange,
  onWorkingDirChange,
  disabled: disabledProp,
  sendBlocked: sendBlockedProp = false,
  draftModelStatus,
  draftModelUnavailable,
  preserveDraftModel = false,
  settingsLocked: settingsLockedProp = false,
  awaitingCreation = false,
  manualCompacting = false,
  isStreaming = false,
  isAgentBusy,
  isSendStarting = false,
  onStop,
  onBeforeVoiceInputStart,
  onStartVoiceConversation,
  voiceConversationDisabled = false,
  voiceConversationDisabledReason,
  voiceConversationActive = false,
  pendingQueue,
  queuePaused = false,
  queueHoldPerMessage = false,
  queueEditingClientId = null,
  queueEditSaving = false,
  onQueueEditSubmit,
  onQueueEditCancel,
  onEditLatestQueuedMessage,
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
  moveDraftOnStorageKeyChange = false,
  focusRequest,
  focusOnOpen = false,
  initialSubmit,
  shortcutFocusKey,
  ownsHardwareComposerActions: hardwareActionsEnabled = true,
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
  bottomDraft = false,
  middleToolbarSlot,
  leadTeamEntry,
  draftTeam,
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
  sharedRemoteModelDisplay,
  selectedFavoriteUid = null,
}: ChatInputProps) {
  const pluginEngineActive = !!pluginEngineSession || (!sessionId && !!pluginEngines?.active);
  const pluginEnginePermissionModes = useMemo(() => {
    if (pluginEngineSession) return pluginEngineSession.engine?.permissionModes ?? PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES;
    const active = !sessionId ? pluginEngines?.active : null;
    if (!active) return undefined;
    return pluginEngines?.engines.find((engine) => isSamePluginEngineChoice(engine, active))?.permissionModes
      ?? PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES;
  }, [pluginEngineSession, pluginEngines, sessionId]);
  const ownsHardwareComposerActions = hardwareActionsEnabled && !modelPickerOnly;
  const runtimeControlsDisabled = Boolean(disabledProp);
  const disabled = runtimeControlsDisabled || modelPickerOnly;
  const pendingImages = attachmentState.pendingImages;
  const hasPendingFiles = Boolean(attachmentState.pendingFiles?.length || pendingImages?.length);
  const sendBlocked = sendBlockedProp || hasPendingFiles;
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
  const settingsLocked = settingsLockedProp || sharedGuest;
  const selfDeviceId = useOptionalAuthDeviceId();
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
  const agentLocationAware = !deviceLinkDeviceId || deviceLinkAgentLocation;
  const agentDeviceId = agentLocationAware ? (_agentDeviceId ?? null) : null;
  const storedCatalogSwitchIntent =
    sessionId && agentLocationAware && !remoteHostId
      ? makerChatStore.getAgentSwitchIntent(sessionId)
      : undefined;
  const intentAgentDeviceId = storedCatalogSwitchIntent?.agentDeviceId;
  const effectiveAgentDeviceId =
    intentAgentDeviceId !== undefined ? intentAgentDeviceId : agentDeviceId;
  const taskStarted = useMemo(
    () => !!sessionId && (messages ?? []).some((message) => message.role === 'assistant'),
    [sessionId, messages],
  );
  const pluginEngineShareCatalogSkipped =
    isProviderShareAgentDeviceId(effectiveAgentDeviceId)
    && (storedCatalogSwitchIntent?.target === 'acp'
      || (pluginEngineActive && !builtinAgentSwitchIntent(storedCatalogSwitchIntent)));
  const catalogDeviceId = modelCatalogKey(
    (pluginEngineShareCatalogSkipped ? undefined : effectiveAgentDeviceId) ?? deviceLinkDeviceId ?? undefined,
    catalogHostDeviceId,
  );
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
  const [alternateSendPreview, setAlternateSendPreview] = useState(false);
  const { enabled: recommendationEnabled } = usePromptRecommendationPreference();
  const recommendation = usePromptRecommendation(sessionId);
  const matchesCompletedReply = completedReplyRevision === undefined || completedReplyRevision === recommendation?.revision;
  const recommendedPrompt = matchesCompletedReply && recommendation?.phase === 'ready' ? recommendation.prompt : null;
  const recommendedPromptRef = useRef<string | null>(null);
  recommendedPromptRef.current = recommendedPrompt;
  const recommendationRef = useRef(recommendation);
  recommendationRef.current = recommendation;
  const showRecommendationRef = useRef(false);
  const promptPreviewInputGuardRef = useRef<() => boolean>(() => false);
  const acceptPromptRecommendationRef = useRef<() => boolean>(() => false);
  const onComposerTypingRef = useRef(onComposerTyping);
  onComposerTypingRef.current = onComposerTyping;
  const companionTypingSessionIdRef = useRef(sessionId);
  companionTypingSessionIdRef.current = sessionId;
  const [composerHydrationGeneration, setComposerHydrationGeneration] = useState(0);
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
  const storageKey = modelPickerOnly ? undefined : draftKey ?? sessionId;
  const composerActionSessionId = sessionId && storageKey === sessionId && deviceLinkDeviceId === null &&
    !remoteHostId && !sharedGuest && !getSessionDeviceId(sessionId) ? sessionId : null;
  const pluginUiCandidates = usePluginUiComposerCandidates(composerActionSessionId !== null);
  const composerRegionVisible = usePluginUiRegions().composer;
  const hasPluginToolbar = pluginUiCandidates.toolbar;
  const [pluginCompletionResult, setPluginCompletionResult] = useState<PluginUiCompletionResult | null>(null);
  const pluginCompletionKeyRef = useRef('');
  const pluginCompletionAuthority = useMemo(() => pluginUiCandidates.completion.length ? crypto.randomUUID() : '', [pluginUiCandidates.completion]);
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
  const inSessionGoalEnabled = !!sessionId && !sharedGuest && !hideRuntimeControls;
  const goalDataOwner = getDataOwnerGeneration();
  const goalDialogScope = useMemo(() => ({ sessionId, storageKey, deviceLinkDeviceId, owner: goalDataOwner, enabled: inSessionGoalEnabled }),
    [sessionId, storageKey, deviceLinkDeviceId, goalDataOwner, inSessionGoalEnabled]);
  type GoalDialogRequest = { scope: typeof goalDialogScope; key: number; initialObjective: string };
  const [sessionGoalDialog, setSessionGoalDialog] = useState<GoalDialogRequest | null>(null);
  const goalDialogKey = useRef(0);
  const activeGoalDialog = inSessionGoalEnabled && sessionGoalDialog?.scope === goalDialogScope
    ? sessionGoalDialog : null;
  const goalDialogCommit = useRef<{ scope: typeof goalDialogScope; active: GoalDialogRequest | null } | null>(null);
  useLayoutEffect(() => {
    goalDialogCommit.current = { scope: goalDialogScope, active: activeGoalDialog };
    if (!activeGoalDialog && sessionGoalDialog) {
      setSessionGoalDialog((current) => current === sessionGoalDialog ? null : current);
    }
    return () => { goalDialogCommit.current = null; };
  }, [goalDialogScope, activeGoalDialog, sessionGoalDialog]);
  const openSessionGoalDialog = useCallback((initialObjective = '') => {
    if (!goalDialogScope.enabled || goalDialogCommit.current?.scope !== goalDialogScope) return;
    const request = { scope: goalDialogScope, key: ++goalDialogKey.current, initialObjective };
    setSessionGoalDialog((current) => current?.scope === goalDialogScope ? current : request);
  }, [goalDialogScope]);
  useEffect(() => {
    if (!sessionId) return;
    return window.electronAPI.maker.onDesktopCommandTriggered?.((payload) => {
      if (
        payload.command === 'goal' &&
        payload.goalAction === 'open-dialog' &&
        payload.sessionId === sessionId
      ) {
        openSessionGoalDialog();
      }
    });
  }, [sessionId, openSessionGoalDialog]);
  useEffect(() => {
    if (!sessionId) return;
    return window.electronAPI.maker.onSessionCredentialSwitchApplied?.((payload) => {
      if (payload.sessionId !== sessionId) return;
      if (deviceLinkDeviceId || getSessionDeviceId(sessionId)) return;
      toast.success(t('newChat.chatInput.credentialSwitchApplied'), { duration: 3000 });
    });
  }, [deviceLinkDeviceId, sessionId, t]);
  useEffect(() => {
    if (!sessionId) return;
    return window.electronAPI.maker.onSessionCredentialSwitchFailed?.((payload) => {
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
  const showStopButton = isAgentBusy ?? isStreaming;
  const canStop = showStopButton || isSendStarting;
  const { confirm: confirmDialog } = useConfirmDialog();

  const voiceInputHandleUndoKeyDownRef = useRef<((event: KeyboardEvent) => boolean) | null>(null);
  const onStopRef = useRef(onStop);
  onStopRef.current = onStop;
  const handleStop = useCallback(() => {
    onStop?.('stop-button');
  }, [onStop]);
  const showStopButtonRef = useRef(showStopButton);
  showStopButtonRef.current = showStopButton;
  const canStopRef = useRef(canStop);
  canStopRef.current = canStop;
  const visibleQueue = pendingQueue?.filter((item) => !isHiddenPendingQueueClientId(item.clientId)) ?? [];
  const visibleQueueHead = visibleQueue[0];
  const visibleQueueHeld = queueHoldPerMessage
    ? visibleQueue.every((item) => item.held === true)
    : visibleQueueHead?.held === true;
  const hasPausedQueue = Boolean(visibleQueueHead && (queuePaused || visibleQueueHeld));
  const hasPausedQueueRef = useRef(hasPausedQueue);
  hasPausedQueueRef.current = hasPausedQueue;
  const deliveryChoiceContext = showStopButton || hasPausedQueue;
  const canSteerInCurrentContext = showStopButton ? Boolean(onQueueSteer) : hasPausedQueue;
  const runningDeliveryMode: MessageDeliveryMode = canSteerInCurrentContext ? followUpBehavior : 'queue';
  const alternateDeliveryMode: MessageDeliveryMode = runningDeliveryMode === 'steer' ? 'queue' : 'steer';
  const canSteerRunningTurnRef = useRef(canSteerInCurrentContext);
  canSteerRunningTurnRef.current = canSteerInCurrentContext;
  const defaultDeliveryMode: MessageDeliveryMode = deliveryChoiceContext ? runningDeliveryMode : 'queue';

  const turnGenRef = useRef(0);
  const prevShowStopRender = useRef(false);
  const prevSessionIdRef = useRef(sessionId);
  if (prevSessionIdRef.current !== sessionId) {
    prevSessionIdRef.current = sessionId;
    turnGenRef.current += 1;
    prevShowStopRender.current = false;
    showRecommendationRef.current = false;
  }
  useLayoutEffect(() => {
    const turnStarting = showStopButton && !prevShowStopRender.current;
    prevShowStopRender.current = showStopButton;
    if (turnStarting) {
      turnGenRef.current += 1;
      showRecommendationRef.current = false;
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
  const onEditLatestQueuedMessageRef = useRef(onEditLatestQueuedMessage);
  onEditLatestQueuedMessageRef.current = onEditLatestQueuedMessage;
  const hasPendingFilesRef = useRef(hasPendingFiles);
  hasPendingFilesRef.current = hasPendingFiles;
  const hasPendingFolderTransfersRef = useRef(false);
  const queueEditArrowUpBlockedRef = useRef(disabled || sendBlocked);
  const composerMenuOpenRef = useRef(false);
  const composerEmptyForQueueEditRef = useRef<() => boolean>(() => false);
  const queueEditCancelAllowedRef = useRef(true);
  const mergedCardRef = useRef<HTMLDivElement | null>(null);
  const paletteAnchorRef = useRef<HTMLDivElement | null>(null);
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

  const userHistoryRef = useRef<ComposerHistoryProjection>({ messages: undefined, entries: [] });
  userHistoryRef.current = projectComposerHistory(messages, userHistoryRef.current);
  const historyIndexRef = useRef(-1);
  const draftRef = useRef<JSONContent | null>(null);
  const hydratedHistoryDocumentRef = useRef<ProseMirrorNode | null>(null);

  const isRestoringRef = useRef(false);
  const editorStorageKeyRef = useRef<string | undefined>(storageKey);
  const storageKeyForDraftRef = useRef<string | undefined>(storageKey);
  const cancelledInitialSubmitKeyRef = useRef<string | undefined>(undefined);
  const imeCompositionTokenRef = useRef<{ token: object; localKey: string | undefined } | null>(null);
  const editorDataOwnerRef = useRef(getDataOwnerGeneration());
  const hasHydratedRef = useRef(false);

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
    restoreFiles,
    clearFiles,
  } = attachmentState;
  const latestAttachmentsRef = useRef(attachments);
  const prevAttachmentsPropRef = useRef(attachments);
  if (prevAttachmentsPropRef.current !== attachments) {
    prevAttachmentsPropRef.current = attachments;
    latestAttachmentsRef.current = attachments;
  }
  const [browserComments, setBrowserComments] = useState<BrowserCommentDraftItem[]>([]);
  const browserCommentsRef = useRef<BrowserCommentDraftItem[]>(browserComments);
  browserCommentsRef.current = browserComments;

  const addClipboardImageRef = useRef(addClipboardImage);
  addClipboardImageRef.current = addClipboardImage;
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  const addFolderPathRef = useRef(addFolderPath);
  addFolderPathRef.current = addFolderPath;
  const localAttachmentPickerEnabled = canUseLocalAttachmentPicker({
    sessionId,
    runtimeAgentKind,
    isPluginEngineSession: !!pluginEngineSession,
    remoteHostId,
    deviceLinkDeviceId,
  });
  const suggestionFileInputRef = useRef<HTMLInputElement>(null);
  const pendingFilePicker = useRef<ReturnType<UseAttachmentsReturn['captureFilePicker']> | null>(null);

  const syntheticAtAnchorRef = useRef<number | null>(null);
  const syntheticAtRangeEndRef = useRef<number | null>(null);
  const [syntheticAtAnchor, setSyntheticAtAnchorState] = useState<number | null>(null);
  const [atPanelSearch, setAtPanelSearch] = useState('');
  const [addDirViewOpen, setAddDirViewOpen] = useState(false);
  const openAddDirectoryViewRef = useRef<() => void>(() => {});
  const setSyntheticAtAnchor = useCallback((next: number | null) => {
    const previous = syntheticAtAnchorRef.current;
    syntheticAtAnchorRef.current = next;
    if (next === null) {
      syntheticAtRangeEndRef.current = null;
      setAtPanelSearch('');
    } else if (previous !== next || syntheticAtRangeEndRef.current === null) {
      syntheticAtRangeEndRef.current = next;
    }
    setSyntheticAtAnchorState(next);
  }, []);
  const slashBuddyNameRef = useRef(buddy?.name);
  const inlineSkillFromRef = useRef<number | null>(null);
  slashBuddyNameRef.current = buddy?.name;
  const composerTriggerSnapshotOf = (ed: Editor): TriggerState => {
    if (isRestoringRef.current) inlineSkillFromRef.current = null;
    const typed = detectTrigger(ed.state, slashBuddyNameRef.current, inlineSkillFromRef.current);
    if (typed.kind !== 'slash' || !typed.inlineSkill) inlineSkillFromRef.current = null;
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

  const workingDirRef = useRef<string | null>(workingDir);
  workingDirRef.current = workingDir;
  const remoteHostIdRef = useRef<string | null | undefined>(remoteHostId);
  remoteHostIdRef.current = remoteHostId;
  const deviceLinkDeviceIdRef = useRef<string | null | undefined>(deviceLinkDeviceId);
  deviceLinkDeviceIdRef.current = deviceLinkDeviceId;
  const normalizeRestoredComposerDraft = (
    draftText: JSONContent | null | undefined,
  ): JSONContent | null => draftText ? normalizeComposerDocumentJSON(draftText) : null;
  const tRef = useRef(t);
  tRef.current = t;
  const [pastedTextEditTarget, setPastedTextEditTarget] = useState<{
    nodePos: number;
    originalText: string;
  } | null>(null);

  const [pendingRemoteSwitch, setPendingRemoteSwitch] = useState<{
    model: string;
    effort: Effort;
    providerId: string | null;
    fastMode: boolean | 'ultrafast';
    directModelPick?: true;
  } | null>(null);
  const [remoteSwitchInFlight, setRemoteSwitchInFlight] = useState(false);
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

  const sessionModelLoading = Boolean(sessionId && !initialModel && !runtimeEffective?.model);
  const localVendorDefaults =
    getDraft().lastByVendor[vendorKey === 'pi' ? 'pi' : vendorKey === 'codex' ? 'codex' : 'cc'];
  const storedIntent = useSyncExternalStore(
    useCallback((notify) => sessionId ? makerChatStore.subscribe(sessionId, notify) : () => undefined, [sessionId]),
    () => sessionId ? makerChatStore.getAgentSwitchIntent(sessionId) : null,
    () => null,
  );
  const storedAgentSwitchIntent = !remoteHostId ||
    (runtimeAgentKind && isSameEngineNonPiModelIntent(builtinAgentSwitchIntent(storedIntent), runtimeAgentKind))
    ? storedIntent : null;
  const agentSwitchIntent = builtinAgentSwitchIntent(storedAgentSwitchIntent);
  const pluginEngineSwitchIntent = pluginEngineAgentSwitchIntent(storedAgentSwitchIntent);
  const pluginEngineChoiceLabel = usePluginEngineChoiceLabel();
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
      fastMode: pluginEngineSwitchIntent.fastMode ?? false,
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
  const selectedEffort = composerSelection.display.effort ?? initialEffort ?? '';
  const activeEffort = selectedEffort || baselineEffort || 'low';
  const activePermissionMode: PermissionMode =
    initialPermissionMode ?? localVendorDefaults.permissionMode;

  const currentSessionIdRef = useRef(sessionId);
  const [makePreflight, setMakePreflight] = useState<CindyMakePreflightProps | null>(null);
  currentSessionIdRef.current = sessionId;
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    initialProviderId ?? null,
  );
  useEffect(() => {
    if (pendingRemoteSwitch) return;
    setSelectedProviderId(initialProviderId ?? null);
  }, [initialProviderId, pendingRemoteSwitch]);

  const activeProviderId = runtimeEffective || composerSelection.pending ? composerSelection.display.providerId : selectedProviderId;

  const sessionFavoriteAnchor = useSessionFavoriteAnchor(sessionId ?? null);
  const setSessionFavoriteAnchor = useCallback(
    (next: SessionFavoriteAnchor | null): void => {
      if (!sessionId) return;
      setSessionFavoriteAnchorMemory(sessionId, next);
    },
    [sessionId],
  );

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
  const knownCatalogAgentKind: AgentKind | null =
    pluginEngineActive && !agentSwitchIntent
      ? null
      : (runtimeEffective || composerSelection.pending)
        ? composerSelection.display.agentKind
        : agentKind;
  const needRemoteCatalogCaps = !catalogDeviceId || !(pluginEngineActive && !agentSwitchIntent);
  const ccCaps = useAgentCapabilities(
    !catalogDeviceId || (needRemoteCatalogCaps && (!knownCatalogAgentKind || knownCatalogAgentKind === 'claude-code'))
      ? 'claude-code'
      : null,
    catalogDeviceId,
  );
  const codexCaps = useAgentCapabilities(
    !catalogDeviceId || (needRemoteCatalogCaps && (!knownCatalogAgentKind || knownCatalogAgentKind === 'codex'))
      ? 'codex'
      : null,
    catalogDeviceId,
  );
  const piCaps = useAgentCapabilities(
    !catalogDeviceId ||
      (needRemoteCatalogCaps &&
        (!knownCatalogAgentKind || knownCatalogAgentKind === 'pi' || runtimeAgentKind === 'pi'))
      ? 'pi'
      : null,
    catalogDeviceId,
  );
  const effectiveActiveAgentKind = knownCatalogAgentKind ?? agentKind;
  const activeAgentCapabilities =
    effectiveActiveAgentKind === 'codex'
      ? codexCaps.capabilities
      : effectiveActiveAgentKind === 'pi'
        ? piCaps.capabilities
        : ccCaps.capabilities;

  const hostCcCaps = useAgentCapabilities(
    deviceLinkDeviceId ? 'claude-code' : null,
    deviceLinkDeviceId ?? undefined,
  );
  const hostCodexCaps = useAgentCapabilities(
    deviceLinkDeviceId ? 'codex' : null,
    deviceLinkDeviceId ?? undefined,
  );
  const hostAcceptsNewMakerAgentDevicePref =
    hostCcCaps.capabilities?.supportsNewMakerAgentDevicePref === true ||
    hostCodexCaps.capabilities?.supportsNewMakerAgentDevicePref === true;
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
  const remoteAtomicModelSelectionSupported =
    hostCcCaps.capabilities?.supportsSessionAgentSwitchCas === true ||
    hostCodexCaps.capabilities?.supportsSessionAgentSwitchCas === true;
  const hostSupportsOrcaAgentRelocation =
    hostCcCaps.capabilities?.supportsOrcaAgentRelocation === true ||
    hostCodexCaps.capabilities?.supportsOrcaAgentRelocation === true;
  const hostSupportsOrcaRemoteWorkerAgentRelocation =
    hostCcCaps.capabilities?.supportsOrcaRemoteWorkerAgentRelocation === true ||
    hostCodexCaps.capabilities?.supportsOrcaRemoteWorkerAgentRelocation === true;
  const hostSupportsQueueHeadRetry = !deviceLinkDeviceId
    || hostCcCaps.capabilities?.supportsQueueHeadRetry === true
    || hostCodexCaps.capabilities?.supportsQueueHeadRetry === true;
  const pluginEngineTaskSwitchable = !!pluginEngineSession && !!sessionId && !!pluginEngines
    && (!deviceLinkDeviceId || ccSupportsSessionAgentSwitch || codexSupportsSessionAgentSwitch);
  const sessionAgentSwitchSupported =
    (sessionOrcaRole !== undefined && runtimeAgentKind != null &&
      (!deviceLinkDeviceId || ccSupportsSessionAgentSwitch || codexSupportsSessionAgentSwitch)) ||
    pluginEngineTaskSwitchable;

  const remoteConnStatus = useRemoteSessionConnection(deviceLinkDeviceId ?? undefined);
  const [remoteReconnectEpoch, setRemoteReconnectEpoch] = useState(0);
  const remoteWasConnectedRef = useRef(remoteConnStatus === 'connected');
  useEffect(() => {
    const connected = remoteConnStatus === 'connected';
    if (connected && !remoteWasConnectedRef.current) setRemoteReconnectEpoch((n) => n + 1);
    remoteWasConnectedRef.current = connected;
  }, [remoteConnStatus]);

  useEffect(() => {
    if (!sessionId || remoteHostId || awaitingCreation) return;
    let cancelled = false;
    const writeSeq = getAgentSwitchWriteSeq(sessionId);
    const intentRev = makerChatStore.getAgentSwitchIntentRev(sessionId);
    const switchApi = deviceLinkDeviceId
      ? makerApiForDevice(deviceLinkDeviceId)
      : makerApiFor(sessionId);
    if (!switchApi.getSessionAgentSwitchIntent) return;
    const unsubscribe = makerChatStore.onAgentSwitchIntentPush(sessionId, () => { cancelled = true; });
    void switchApi
      .getSessionAgentSwitchIntent(sessionId)
      .then((authoritativeIntent) => {
        const fresh = isAgentSwitchResponseFresh({
          cancelled: cancelled || !isSessionScopeCurrent(sessionId, currentSessionIdRef.current),
          writeSeqAtStart: writeSeq,
          writeSeqNow: getAgentSwitchWriteSeq(sessionId),
          intentRevAtStart: intentRev,
          intentRevNow: makerChatStore.getAgentSwitchIntentRev(sessionId),
        });
        if (!fresh) return;
        makerChatStore.mirrorAgentSwitchIntent(sessionId, authoritativeIntent);
      })
      .catch(() => {})
      .finally(unsubscribe);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId, deviceLinkDeviceId, remoteHostId, remoteReconnectEpoch, awaitingCreation]);

  const permissionCycleOptions = useMemo(
    () =>
      settingsLocked || sharedGuest || localAppToolPolicy
        ? []
        : (pluginEnginePermissionModes ?? activeAgentCapabilities?.permissionModes ?? []),
    [activeAgentCapabilities, settingsLocked, sharedGuest, pluginEnginePermissionModes, localAppToolPolicy],
  );
  const permissionCycleOptionsRef = useRef(permissionCycleOptions);
  permissionCycleOptionsRef.current = permissionCycleOptions;
  const activePermissionModeRef = useRef(activePermissionMode);
  activePermissionModeRef.current = activePermissionMode;
  const handlePermissionModeChangeRef = useRef<
    (mode: PermissionMode, options?: { confirmFullAccess?: boolean }) => Promise<boolean>
  >(
    async () => false,
  );
  const [permissionShortcutHighlightSeq, setPermissionShortcutHighlightSeq] = useState(0);
  const permissionFeedbackActiveRef = useRef<{
    mounted: boolean;
    sessionId: string | undefined;
    draftKey: string | undefined;
    seq: number;
  }>({
    mounted: true,
    sessionId,
    draftKey,
    seq: 0,
  });
  permissionFeedbackActiveRef.current.sessionId = sessionId;
  permissionFeedbackActiveRef.current.draftKey = draftKey;
  useEffect(() => {
    permissionFeedbackActiveRef.current.mounted = true;
    return () => {
      permissionFeedbackActiveRef.current.mounted = false;
    };
  }, []);
  const notifyPermissionShortcutSwitchRef = useRef<
    (mode: PermissionMode, optionsAtTrigger: readonly PermissionModeDescriptor[]) => void
  >(() => {});

  const planModeSupported = !pluginEngineActive && activeAgentCapabilities?.planMode?.supported === true;
  const requestPlanModeChange = useCallback(
    (next: boolean) => {
      void Promise.resolve(onPlanModeChange?.(next)).catch((err: unknown) => {
        const fallback = t(mapIpcErrorToI18nKey(err, { fallback: 'ipcError.INTERNAL' }));
        const remoteCode = parseAgentErrorCode(err instanceof Error ? err.message : String(err))?.code;
        toast.error(remoteCode ? t(`chat.remoteError.${remoteCode}`, { defaultValue: fallback }) : fallback);
      });
    },
    [onPlanModeChange, t],
  );
  const planModeEntry =
    !sharedGuest && !settingsLocked && planModeSupported && onPlanModeChange
      ? { enabled: planModeEnabled, onToggle: requestPlanModeChange }
      : undefined;
  const currentModelAgentKind: AgentKind | null = useMemo(() => {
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
  const taskAccount = useSessionSubscriptionAccount(
    sessionId && !catalogDeviceId && !sshHostId ? activeProviderId : null,
    null,
  );
  const followsMovedCodexAccount = runtimeAgentKind === 'codex'
    && isMovedCodexSubscriptionAccount(activeProviderId, taskAccount);
  const taskSourceProvider = useMemo(
    () => sessionId && !catalogDeviceId && !sshHostId
      && activeProviderId === (runtimeEffective ? runtimeEffective.providerId : initialProviderId)
      ? followedAccountSourceProvider({
          providers: localProviders.providers,
          providerId: activeProviderId,
          account: taskAccount,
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
  const hasRemoteAgentRail =
    agentLocationAware && !remoteHostId && Boolean(remoteAgentDevices && remoteAgentDevices.length > 0);
  const unifiedModelPanelEnabled = !catalogDeviceId || !remoteProviders.unsupported || hasRemoteAgentRail;
  const { availableVendors: runtimeAvailableVendors, loaded: runtimeAgentsLoaded } =
    useAvailableAgents(catalogDeviceId);
  const unifiedAgents = useMemo<readonly AgentKind[] | undefined>(() => {
    if (!runtimeAgentsLoaded) return undefined;
    const kinds = UNIFIED_AGENT_KINDS.filter(
      (kind) => (!preserveDraftModel && kind === agentKind) || runtimeAvailableVendors.has(agentKindToVendor(kind)),
    );
    return kinds.length > 0 || preserveDraftModel ? kinds : undefined;
  }, [runtimeAgentsLoaded, runtimeAvailableVendors, agentKind, preserveDraftModel]);
  const preserveSshCodexRoute = !!sessionId && !!sshCodexHostId &&
    !!activeModel && activeModel === (runtimeEffective?.model ?? initialModel) &&
    (activeProviderId ?? null) === (runtimeEffective ? runtimeEffective.providerId ?? null : initialProviderId ?? null) &&
    (!activeProviderId || activeProviderId === 'openai');
  const enforceConnectedSourceGate = (!sessionId || !catalogDeviceId) && !preserveSshCodexRoute;
  const sendRoutesOwnModel = (!sessionId && (!!modelGroups?.active || !!pluginModels?.active)) || pluginEngineActive || !!pluginEngineSwitchIntent;
  const remoteModelListBlocked = !sendRoutesOwnModel && (
    (!!catalogDeviceId && enforceConnectedSourceGate && remoteModelListStatus !== 'ready') ||
    (!!sshCodexHostId && sshCodexProviders.status !== 'ready'));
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
    (!catalogDeviceId || !remoteProviders.unsupported) &&
    !hasConnectedSendSource;

  const selectedSourceDisconnected =
    !!sessionId &&
    !catalogDeviceId &&
    !preserveSshCodexRoute &&
    !pluginEngineSwitchIntent &&
    isSelectedSourceDisconnected({
      providers,
      agent: currentModelAgentKind,
      modelId: activeModel,
      selectedProviderId: activeProviderId,
      providersLoading,
    });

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
  const canRecoverManagedSource = ((unchangedHostSelection && allowManagedSourceSwitch) || pendingManagedRouteSwitch) &&
    !sshCodexSourceUnsupported && (selectedSourceDisconnected || noConnectedSource || !!catalogDeviceId);

  const effectiveSourceId = useMemo<string | null>(() => {
    const kind = currentModelAgentKind;
    if (!kind) return null;
    return effectiveSourceIdForModel(providers, activeProviderId, activeModel, kind);
  }, [providers, currentModelAgentKind, activeProviderId, activeModel]);

  const sendCurrentSelection = isSameEngineNonPiModelIntent(agentSwitchIntent, composerSelection.current.agentKind);
  const sendModel = sendCurrentSelection ? composerSelection.current.model : activeModel;
  const sendEffort = sendCurrentSelection ? composerSelection.current.effort ?? '' : selectedEffort;
  const sendProviderId = (sendCurrentSelection ? composerSelection.current.providerId : activeProviderId) || null;

  useProviderModelMemoryVersion();
  useAgentDeviceModelMemoryVersion();
  const modelMemory = useMemo<ModelMemoryAccessors | undefined>(() => {
    if (sshHostId) return SSH_PROJECT_MODEL_MEMORY;
    if (effectiveAgentDeviceId) return agentDeviceModelMemoryAccessors(effectiveAgentDeviceId);
    if (modelMemoryOverride) return modelMemoryOverride;
    if (deviceLinkDeviceId) return undefined;
    if (!sessionId || ('__CINDY_HOST_WEB__' in window && window.__CINDY_HOST_WEB__ === true)) return LOCAL_MODEL_MEMORY;
    const save = (agent: AgentKind, providerId: string, model: string, patch: { effort?: Effort; fast?: boolean | 'ultrafast' }) => {
      void window.electronAPI.setSessionModelPref({ sessionId, agent, providerId, model, ...patch })
        .catch(error => toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' }))));
    };
    return {
      ...LOCAL_MODEL_MEMORY,
      setEffort: (agent, providerId, model, effort) => save(agent, providerId, model, { effort }),
      setFast: (agent, providerId, model, fast) => save(agent, providerId, model, { fast }),
    };
  }, [effectiveAgentDeviceId, deviceLinkDeviceId, modelMemoryOverride, sshHostId, sessionId, t]);
  const taskComputerModelMemory = deviceLinkDeviceId ? modelMemoryOverride : LOCAL_MODEL_MEMORY;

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
  const [sendDispatchInFlight, setSendDispatchInFlight] = useState(false);
  const [waitingForFolders, setWaitingForFolders] = useState(false);
  const waitingForFoldersRef = useRef(false);
  const remoteDefaultsBlocked = !!remoteDraftDefaults && remoteDraftDefaults.status !== 'ready';
  const remoteSendWaitable = (!remoteModelListBlocked || (!sshCodexHostId && canWaitForRemoteModels(remoteModelListStatus, [
    remoteProviders.unsupported ? null : remoteProviders.error,
    ...(currentModelAgentKind
      ? [currentModelAgentKind === 'claude-code' ? ccCaps.error : currentModelAgentKind === 'codex' ? codexCaps.error : piCaps.error]
      : [ccCaps.error, codexCaps.error, piCaps.error]),
  ]))) && (!remoteDefaultsBlocked || canWaitForRemoteModels(remoteDraftDefaults.status, [remoteDraftDefaults.error]));
  const remoteSendShouldWait = (remoteModelListBlocked || remoteDefaultsBlocked) && remoteSendWaitable;
  const remoteModelSendWait = useRemoteModelSendWait<MessageDeliveryMode>({
    scope: `${storageKey ?? sessionId ?? ''}:${catalogDeviceId ?? ''}`,
    blocked: remoteModelListBlocked || remoteDefaultsBlocked || !!draftModelPending,
    waitable: remoteSendWaitable,
    settleKey: `${currentModelAgentKind ?? ''}:${activeModel}:${activeProviderId ?? ''}`,
    reload: async () => {
      if (remoteDraftDefaults?.status === 'error') remoteDraftDefaults.reload();
      if (!catalogDeviceId || !remoteModelListBlocked) return;
      await Promise.allSettled([
        prefetchDeviceProviders(catalogDeviceId, { revalidate: true }),
        prefetchDeviceCapabilities(catalogDeviceId, currentModelAgentKind ? [currentModelAgentKind] : undefined),
      ]);
    },
    onReady: (mode) => { void dispatchSendRef.current(mode); },
    onGiveUp: (reason) => {
      toast.error(t(reason === 'timeout'
        ? 'newChat.modelSelector.remoteSendWaitTimedOut'
        : 'newChat.modelSelector.remoteLoadFailed'));
    },
  });
  const { waiting: waitingForRemoteModels, start: waitForRemoteModels } = remoteModelSendWait;
  const [allowTypeDuringSend, setAllowTypeDuringSend] = useState(false);
  const queueEditSaveInFlight = Boolean(queueEditingClientId && queueEditSaving);
  const queueEditBusy = sendDispatchInFlight || queueEditSaveInFlight;
  queueEditCancelAllowedRef.current = !queueEditBusy && !waitingForFolders && !waitingForRemoteModels;
  const composerEditorLocked = disabled || queueEditBusy || waitingForFolders || waitingForRemoteModels;
  const composerMutationLockedRef = useRef(composerEditorLocked);
  composerMutationLockedRef.current = composerEditorLocked;
  useEffect(() => storageKey && localAttachmentPickerEnabled
    ? registerComposerTarget(storageKey, () => mergedCardRef.current, () => composerMutationLockedRef.current)
    : undefined, [storageKey, localAttachmentPickerEnabled]);

  useEffect(() => {
    setWorkingDir(initialWorkingDir ?? null);
  }, [initialWorkingDir]);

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
  useEffect(() => storageKey ? registerDraftEditor(storageKey, {
    flush: () => {
      if (storageKeyForDraftRef.current === storageKey) draftSaveSchedulerRef.current?.flush();
    },
    hasText: () => {
      const current = editorRef.current;
      return storageKeyForDraftRef.current === storageKey && !!current && !current.isDestroyed &&
        tiptapDocHasContent(current.getJSON());
    },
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
  const editor = useEditor({
    shouldRerenderOnTransaction: false,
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
        showOnlyWhenEditable: true,
        showOnlyCurrent: false,
      }),
      MentionChipNode,
      ComposerQuoteNode,
      PastedTextChipNode,
      ComposerClipboardOrigin,
      WindowsSelectionReplacement.configure({
        enabled: window.electronAPI.platform === 'win32',
      }),
      ComposerLineEdgeKeymap.configure({
        enabled: window.electronAPI.platform === 'darwin',
      }),
      ComposerVimExtension.configure({
        enabled: vimModeEnabled,
        onStateChange: (snapshot) => onComposerVimStateChangeRef.current(snapshot),
      }),
      EmptyDocSelectionGuard,
      CjkPunctDecoration,
      ComposerListIndentDecoration,
      VoiceInputDraftDecoration,
      MentionDragCaretDecoration,
      GhostCommandDecoration,
      SlashCommandDecoration,
      QuickStartPillMark,
      ComposerEscapePassthrough,
    ],
    editorProps: {
      transformCopied: transformComposerCopiedSlice,
      clipboardTextSerializer: (slice) => serializeEditorSlice(editorRef.current, slice),
      handleTextInput: (view, from, to, text) => {
        if (text === '/' && from === to && !view.composing) inlineSkillFromRef.current = from;
        markComposerTypingActivity();
        pulseComposerTypingActive(companionTypingSessionIdRef.current);
        const leadingSlash = (from === 1 ? text : view.state.doc.textContent).startsWith('/');
        onComposerTypingRef.current?.(leadingSlash);
        return false;
      },
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': resolvedPlaceholder,
        class: cn(
          'w-full min-h-[22px] max-h-[186px] overflow-y-auto py-[3px] -my-[3px] pr-[11px]',
          'text-15 leading-[1.467] font-normal tabular-nums',
          'text-[var(--chat-input-text)]',
          'focus:outline-none',
        ),
      },
      handleDOMEvents: {
        dragstart: (_view, event) => {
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
        compositionstart: () => {
          const previous = imeCompositionTokenRef.current;
          const localKey = storageKeyForDraftRef.current;
          cancelledInitialSubmitKeyRef.current = localKey;
          if (previous && previous.localKey !== localKey) {
            setComposerDraftImeComposing(false, previous.localKey, 'cancelled', undefined, previous.token);
          }
          const token = previous && previous.localKey === localKey ? previous.token : {};
          imeCompositionTokenRef.current = { token, localKey };
          setComposerDraftImeComposing(true, localKey, undefined, undefined, token);
          return false;
        },
        compositionend: (view) => {
          const composition = imeCompositionTokenRef.current;
          imeCompositionTokenRef.current = null;
          if (composition) {
            setComposerDraftImeComposing(false, storageKeyForDraftRef.current, 'confirmed', view.state.doc.toJSON(), composition.token);
          }
          setTimeout(() => {
            if (view.isDestroyed || view.composing) return;
            promoteTrailingPlainListParagraph(view);
          }, 0);
          return false;
        },
      },
      handleClickOn(_view, _pos, node, nodePos, _event, direct) {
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
        const text = event.clipboardData?.getData('text/plain');
        const html = event.clipboardData?.getData('text/html');
        const carriesChips = !!html && htmlCarriesOwnChipMarkup(html);
        const isOwnSignedChips = carriesChips && resolveOwnComposerHtml(html) !== null;

        const items = event.clipboardData?.items;
        const clipboardImages: File[] = [];
        if (items && items.length > 0) {
          const filesWithPath: File[] = [];
          let handledRealFile = false;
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
              }
              if (folderPath) {
                addFolderPathRef.current(folderPath, file);
                handledRealFile = true;
              }
              continue;
            }
            let realPath = '';
            try {
              realPath = window.electronAPI.getFilePath(file);
            } catch {
            }
            if (realPath) {
              filesWithPath.push(file);
              handledRealFile = true;
            } else if (item.type.startsWith('image/')) {
              clipboardImages.push(file);
            }
          }
          if (filesWithPath.length > 0) addFilesRef.current(filesWithPath);
          if (handledRealFile) {
            for (const image of clipboardImages) addClipboardImageRef.current(image);
            return true;
          }
        }

        const markdownTable =
          html &&
          !isOwnSignedChips &&
          !isSelectionInListOrCodeBlock(
            view,
            serializeComposerDocumentPrefix(view.state.doc, view.state.selection.from),
          )
            ? pastedTableToMarkdown(html, text)
            : null;
        if (markdownTable) {
          event.preventDefault();
          dispatchPastedTablePaste(view, markdownTable, (lines) =>
            tRef.current('newChat.pastedText.chipLabel', { lines }),
          );
          return true;
        }

        if (clipboardImages.length > 0) {
          for (const image of clipboardImages) addClipboardImageRef.current(image);
          return true;
        }

        if (isOwnSignedChips) return false;

        if (text && isLongPasteText(text)) {
          event.preventDefault();
          const display = tRef.current('newChat.pastedText.chipLabel', {
            lines: countPasteLines(text),
          });
          const node = view.state.schema.nodes.pastedTextChip.create({ text, display });
          view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
          return true;
        }

        const segments = text
          ? segmentPastedContent(text, { workingDir: workingDirRef.current })
          : null;
        if (segments) {
          event.preventDefault();
          const { state } = view;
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
        return text ? handleComposerTextPaste(view, text, html, carriesChips ? Slice.empty : slice) : false;
      },
      handleDrop(_view, event) {
        if (readSessionLinkDrop(event.dataTransfer)) {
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
        if (event.key === 'Backspace' || event.key === 'Delete') {
          markComposerTypingActivity();
          pulseComposerTypingActive(companionTypingSessionIdRef.current);
        }
        if (
          !['Shift', 'Meta', 'Control', 'Alt', 'CapsLock'].includes(event.key) &&
          promptPreviewInputGuardRef.current()
        ) {
          event.preventDefault();
          return true;
        }

        if (voiceInputHandleUndoKeyDownRef.current?.(event)) {
          event.preventDefault();
          return true;
        }

        const bridge = panelBridgeRef.current;
        if (bridge?.captureKey(event)) {
          event.preventDefault();
          return true;
        }

        if (handleComposerListTab(view, event)) {
          event.preventDefault();
          return true;
        }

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

        if (
          !event.repeat &&
          !event.isComposing &&
          getAppShortcutCombos('cycle-permission-mode').some((c) => matchesKeyboardEvent(event, c))
        ) {
          if (disabledRef.current) return false;
          const optionsAtTrigger = permissionCycleOptionsRef.current;
          const next = getNextPermissionMode(
            activePermissionModeRef.current,
            optionsAtTrigger,
          );
          if (!next) return false;
          event.preventDefault();
          const sessionAtTrigger = permissionFeedbackActiveRef.current.sessionId;
          const draftKeyAtTrigger = permissionFeedbackActiveRef.current.draftKey;
          const seqAtTrigger = ++permissionFeedbackActiveRef.current.seq;
          void handlePermissionModeChangeRef.current(next, { confirmFullAccess: true }).then((applied) => {
            const active = permissionFeedbackActiveRef.current;
            if (
              applied &&
              active.mounted &&
              active.sessionId === sessionAtTrigger &&
              active.draftKey === draftKeyAtTrigger &&
              active.seq === seqAtTrigger
            ) {
              notifyPermissionShortcutSwitchRef.current(next, optionsAtTrigger);
            }
          });
          return true;
        }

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
          if (canStopRef.current && onStopRef.current) {
            event.preventDefault();
            onStopRef.current('escape-key');
            return true;
          }
          return false;
        }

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

        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          if (queueEditingClientIdRef.current) return false;

          const editorInstance = view.state.doc;
          const idx = historyIndexRef.current;
          const isEmpty = composerDocIsEmpty(editorInstance);
          if (
            event.key === 'ArrowUp' &&
            idx === -1 &&
            isEmpty &&
            view.editable &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.repeat &&
            !event.isComposing &&
            event.keyCode !== 229 &&
            !view.composing &&
            !imeCompositionTokenRef.current &&
            !composerMenuOpenRef.current &&
            !queueEditArrowUpBlockedRef.current &&
            composerEmptyForQueueEditRef.current() &&
            onEditLatestQueuedMessageRef.current?.()
          ) {
            event.preventDefault();
            return true;
          }

          const history = userHistoryRef.current.entries;
          if (history.length === 0) return false;

          const isUnmodifiedHydratedHistory =
            idx >= 0 && hydratedHistoryDocumentRef.current?.eq(editorInstance) === true;
          if (!isUnmodifiedHydratedHistory && !isEmpty) return false;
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
            if (idx === -1 && !isEmpty) return false;
            if (idx === -1) {
              draftRef.current = view.state.doc.toJSON();
            }
            const next = Math.min(idx + 1, history.length - 1);
            if (next === idx) return false;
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

        if (handleComposerListEnter(view, event, getComposerSendShortcutPreference(), isMultiline)) {
          event.preventDefault();
          return true;
        }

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
    onUpdate: ({ editor: ed, transaction }) => {
      const syntheticRangeEnd = syntheticAtRangeEndRef.current;
      if (syntheticRangeEnd !== null && transaction.docChanged) {
        syntheticAtRangeEndRef.current = transaction.mapping.map(syntheticRangeEnd, 1);
      }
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
      if (isRestoringRef.current) {
        scheduleCaretScroll(ed);
        return;
      }
      if (
        transaction.docChanged &&
        (ed.view.composing || transaction.getMeta('composition') === true)
      ) {
        markComposerTypingActivity();
        pulseComposerTypingActive(companionTypingSessionIdRef.current);
        onComposerTypingRef.current?.(ed.getText().startsWith('/'));
      }
      if (!hasHydratedRef.current) {
        scheduleCaretScroll(ed);
        return;
      }
      const sk = storageKeyForDraftRef.current;
      if (!sk) {
        scheduleCaretScroll(ed);
        return;
      }
      if (transaction.docChanged && composerDocIsEmpty(ed.state.doc)) clearComposerVoiceDictation(sk);
      if (transaction.docChanged) invalidateEditedComposerSuggestion(sk, transaction.before, ed.state.doc);
      const dataOwnerAtSchedule = editorDataOwnerRef.current;
      draftSaveSchedulerRef.current?.schedule(() => {
        if (storageKeyForDraftRef.current !== sk) return;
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
      scheduleCaretScroll(ed);
    },
    onBlur: () => {
      draftSaveSchedulerRef.current?.flush();
      setTimeout(() => {
        const active = document.activeElement;
        if (active instanceof Element && active.closest('[data-composer-suggestion-search]')) return;
        if (!panelHoverRef.current) {
          const ed = editorRef.current;
          if (!ed) return;
          const t = detectTrigger(ed.state, slashBuddyNameRef.current, inlineSkillFromRef.current);
          if (t.kind === 'slash') setSuppressedSlashAt(t.from);
          else if (t.kind === 'at') setSuppressedAtAt(t.from);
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
      const href = readSessionLinkDrop(e.dataTransfer);
      if (!href) return false;
      const at = lastComposerSelectionFromRef.current ?? editor.state.selection.from;
      appendMentionChip(editor, pastedSessionChipAttrs({ href, label: null }), { at });
      lastComposerSelectionFromRef.current = editor.state.selection.from;
      resolveSessionChipTitles(editor);
      return true;
    },
    [editor],
  );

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

  useEffect(() => {
    if (!editor || !sessionId) return;
    return subscribeSessionLinkInsert(({ targetSessionId, ...link }) => {
      if (targetSessionId !== sessionId || editor.isDestroyed) return;
      const at = lastComposerSelectionFromRef.current ?? editor.state.selection.from;
      appendMentionChip(editor, pastedSessionChipAttrs({ ...link, label: null }), { at });
      lastComposerSelectionFromRef.current = editor.state.selection.from;
      resolveSessionChipTitles(editor);
    });
  }, [editor, sessionId]);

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

      if (text.length > LONG_PASTE_MAX_CHARS) {
        replacePastedTextChipWithPlainText(
          currentEditor,
          pastedTextEditTarget.nodePos,
          pastedTextEditTarget.originalText,
          text,
        );
        return;
      }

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
    requestAnimationFrame(() => editorRef.current?.commands.focus());
  }, []);

  const installedGhosts = useInstalledGhosts(deviceLinkDeviceId === null);
  const installedGhostsRef = useRef(installedGhosts);
  installedGhostsRef.current = installedGhosts;
  const inlineSkillFrom = editorStorageKeyRef.current === storageKey && isDataOwnerIdCurrent(editorDataOwnerRef.current)
    ? inlineSkillFromRef.current
    : null;
  const trigger: TriggerState = editor
    ? detectTrigger(editor.state, buddy?.name, inlineSkillFrom)
    : NONE_TRIGGER;
  const inlineSkill = trigger.kind === 'slash' && trigger.inlineSkill === true;
  const pluginCompletionKey = !inlineSkill && pluginUiCandidates.completion.length && trigger.kind !== 'none' &&
    (trigger.kind === 'at' || trigger.sigil === '/') && !remoteHostId && !deviceLinkDeviceId
    ? JSON.stringify([storageKey, pluginCompletionAuthority, trigger.kind, trigger.from, trigger.query]) : '';
  pluginCompletionKeyRef.current = pluginCompletionKey;
  const pluginCompletionItems = pluginCompletionKey && pluginCompletionResult?.key === pluginCompletionKey
    ? pluginCompletionResult.items : undefined;
  const canInsertPluginCompletion = (from: number, query: string, key: string) => {
    if (!editor || editor.isDestroyed || editor.view.composing || composerMutationLockedRef.current) return false;
    if (pluginCompletionKeyRef.current !== key || !editor.state.selection.empty) return false;
    const typedSigil = editor.state.doc.textBetween(from, from + 1);
    const run = editor.state.doc.textBetween(from, editor.state.selection.from, '\n', '\uFFFC');
    return run === `${typedSigil}${query}`;
  };
  const pluginMenuOpen =
    syntheticAtAnchor !== null ||
    trigger.kind === 'at' ||
    (trigger.kind === 'slash' && trigger.sigil === '$');
  const remoteComposerGhosts = useRemoteComposerGhosts(
    deviceLinkDeviceId,
    workingDir,
    pluginMenuOpen,
    remoteReconnectEpoch,
  );
  const localDisabledGhostIds = useWorkdirDisabledGhostIds(workingDir, installedGhosts, deviceLinkDeviceId === null);
  const recentGhostIds = useGhostRecentUsageIds(deviceLinkDeviceId === null);
  const localGhostOrder = useMemo<GhostComposerOrderHints | undefined>(() => {
    if (deviceLinkDeviceId !== null) return undefined;
    if (!pluginMenuOpen) return { recentIds: recentGhostIds };
    const updatedAtById = new Map<string, number>();
    try {
      const snapshot = window.electronAPI?.ghosts?.recommendationsSync?.();
      for (const source of snapshot?.sources ?? []) {
        if (typeof source.updatedAt === 'number' && Number.isFinite(source.updatedAt) && source.updatedAt > 0) {
          updatedAtById.set(source.ghostId, source.updatedAt);
        }
      }
    } catch {
    }
    return { recentIds: recentGhostIds, updatedAtById };
  }, [deviceLinkDeviceId, installedGhosts, recentGhostIds, pluginMenuOpen]);
  const pluginsForMenu = useMemo(
    () => deviceLinkDeviceId
      ? remoteComposerGhosts.ghosts
      : deviceLinkDeviceId === null && localDisabledGhostIds
        ? projectGhostComposerEntries(installedGhosts, [...localDisabledGhostIds], localGhostOrder)
        : [],
    [deviceLinkDeviceId, remoteComposerGhosts.ghosts, installedGhosts, localDisabledGhostIds, localGhostOrder],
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
  const pluginSuggestions = useMemo<ComposerPluginSuggestion[]>(() => {
    const items: ComposerPluginSuggestion[] = [];
    for (const ghost of pluginsForMenu) {
      const entryKey = ghost.manifest.command;
      if (!entryKey) continue;
      const instanceId = installedGhostStoragePart(ghost);
      if (!pluginAvailableIds.has(instanceId)) continue;
      items.push({
        item: {
          type: 'plugin-command' as const,
          name: ghost.manifest.name,
          relPath: entryKey,
          pluginId: instanceId,
          ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
          sourceLabel: entryKey,
          ...resourceSearchKeys(
            `${ghost.manifest.name} ${entryKey}`,
            `${entryKey} ${instanceId}`,
          ),
        },
      });
    }
    return items;
  }, [pluginsForMenu, pluginAvailableIds]);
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
      onTranscriptLanded: () => markComposerVoiceDictation(storageKeyForDraftRef.current),
    }),
    [handleVoiceInputPermissionRequired],
  );

  const voiceInputBusyRef = useRef(false);
  const voiceInputStopAndSendPromiseRef = useRef<Promise<void> | null>(null);
  const onComposerVoiceDetachedRef = useRef(onComposerVoiceDetached);
  onComposerVoiceDetachedRef.current = onComposerVoiceDetached;

  useEffect(() => {
    if (!editor) return;
    const dataOwnerAtEffect = editorDataOwnerRef.current;
    return () => {
      if (!isDataOwnerIdCurrent(dataOwnerAtEffect)) {
        draftSaveSchedulerRef.current?.cancel();
        return;
      }
      draftSaveSchedulerRef.current?.flush();
      const editorStorageKey = storageKeyForDraftRef.current;
      if (!editorStorageKey || !hasHydratedRef.current) return;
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
  useEffect(() => () => {
    const composition = imeCompositionTokenRef.current;
    imeCompositionTokenRef.current = null;
    if (composition) setComposerDraftImeComposing(false, composition.localKey, 'cancelled', undefined, composition.token);
  }, []);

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
  queueEditArrowUpBlockedRef.current = composerMutationLocked || sendBlocked;
  const canReceiveComposerDrag = () => !!sessionId && storageKey === sessionId && !sharedGuest &&
    !composerMutationLocked && !remoteHostId && !deviceLinkDeviceId && !getSessionDeviceId(sessionId) &&
    typeof window.electronAPI?.maker?.redeemComposerAttachmentDrag === 'function';
  const showSpeakerFilteredNotice = voiceInput.speakerFiltered && voiceBusyOnCurrentComposer;
  useEffect(() => {
    onComposerVoiceBusyChange?.(voiceBusyOnCurrentComposer);
  }, [onComposerVoiceBusyChange, voiceBusyOnCurrentComposer]);
  const recordingForCompanion = voiceBusyOnCurrentComposer && voiceInput.state === 'listening';
  useEffect(() => {
    setComposerVoiceInputActive(sessionId, recordingForCompanion);
    return () => {
      setComposerVoiceInputActive(sessionId, false);
      clearComposerTypingActive(sessionId);
    };
  }, [sessionId, recordingForCompanion]);
  const typingLockedOutsideDictation =
    disabled || waitingForFolders || waitingForRemoteModels || (sendDispatchInFlight && !allowTypeDuringSend);
  const composerTypingLocked = typingLockedOutsideDictation || voiceBusyOnCurrentComposer;
  const retainVoiceInputContext =
    voiceBusyOnCurrentComposer && !typingLockedOutsideDictation && window.electronAPI?.platform === 'darwin';
  composerMutationLockedRef.current = composerTypingLocked;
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
    onComposerTypingRef.current?.();
    return voiceInput.start({
      startedAt: performance.now(),
      beforeStart: onBeforeVoiceInputStart,
      onStartFeedback: voiceInputSettings.playInteractionSound ? playVoiceInputStartCue : undefined,
    });
  }, [onBeforeVoiceInputStart, voiceInput.start, voiceInputSettings.playInteractionSound]);

  const handleVoiceInputButtonStart = useCallback((): boolean => {
    if (editor && !editor.isDestroyed && editor.isEditable && !editor.isFocused) editor.view.focus();
    return handleVoiceInputStart();
  }, [editor, handleVoiceInputStart]);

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
  const voiceCancelCountRef = useRef(0);
  const handleVoiceInputCancel = useCallback(() => {
    voiceCancelCountRef.current += 1;
    return voiceInput.cancel();
  }, [voiceInput.cancel]);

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
  const voiceInputCancelRef = useRef(handleVoiceInputCancel);
  const voiceInputStopAndSendRef = useRef<
    (deliveryMode?: MessageDeliveryMode) => void | Promise<void>
  >(() => {});
  const composerSubmitRequestSendRef = useRef<(() => void | Promise<void>) | null>(null);
  const voiceInputCanStopAndSendRef = useRef(false);
  const composerCanSubmitRef = useRef(false);
  const handleVoiceInputStartRef = useRef(handleVoiceInputStart);
  const disabledRef = useRef(composerEditorLocked);
  const disableAutofocusRef = useRef(disableAutofocus);
  const focusOnStorageKeyChangeRef = useRef(focusOnStorageKeyChange);
  const moveDraftOnStorageKeyChangeRef = useRef(moveDraftOnStorageKeyChange);
  moveDraftOnStorageKeyChangeRef.current = moveDraftOnStorageKeyChange;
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
    voiceInputCancelRef.current = handleVoiceInputCancel;
    handleVoiceInputStartRef.current = handleVoiceInputStart;
    disabledRef.current = composerEditorLocked;
    disableAutofocusRef.current = disableAutofocus;
    focusOnStorageKeyChangeRef.current = focusOnStorageKeyChange;
  }, [
    composerEditorLocked,
    disableAutofocus,
    focusOnStorageKeyChange,
    handleVoiceInputCancel,
    handleVoiceInputStart,
    handleVoiceInputStopWithRefinement,
    voiceInput.getState,
    voiceInput.handleUndoKeyDown,
    voiceInput.prepare,
    voiceInput.state,
  ]);

  useEffect(() => {
    let shortcutTarget: string | null = null;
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
      if (event.repeat && event.code === shortcutTarget) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const currentState = voiceInputStateRef.current;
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

      const currentPress = voiceShortcutPressRef.current;
      if (currentPress && !isVoiceInputShortcutKey(event, currentPress.shortcut)) {
        clearPressTimer();
        voiceShortcutPressRef.current = null;
        void voiceInputStopRef.current();
        return;
      }

      const shortcut = voiceShortcutRef.current;
      if (!shortcut || event.repeat || event.isComposing) return;
      if (!isVoiceInputShortcutMatch(event, shortcut)) return;
      if (disabledRef.current || !editorRef.current || editorRef.current.isDestroyed) return;

      if (isVoiceInputIdleLike(currentState) && !editorRef.current.isFocused) {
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
      shortcutTarget = shortcut.code;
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
      if (event.code === shortcutTarget) shortcutTarget = null;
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
      shortcutTarget = null;
      if (!voiceShortcutPressRef.current) return;
      clearPressTimer();
      voiceShortcutPressRef.current = null;
      void voiceInputStopRef.current();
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
        selectionLockTarget?.removeAttribute('data-voice-holding');
        releaseCapture();
      },
    });
    composerLongPressGestureRef.current = gesture;
    armComposerLongPressCaptureRef.current = (pointerId, target) => {
      capture = { pointerId, target };
    };

    const handlePointerMove = (event: PointerEvent) => {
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
      releaseCapture();
    };
    const handleAbort = () => {
      gesture.release();
      releaseCapture();
      clearSelectionLock();
    };
    const preventHeldSelection = (event: Event) => {
      if (selectionLockTarget) event.preventDefault();
    };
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
    const atom = target.closest('[contenteditable="false"]');
    if (atom && atom !== editorElement && editorElement.contains(atom)) return;
    if (!isComposerLongPressVoiceReady()) return;
    gesture.press({ x: event.clientX, y: event.clientY });
  }, []);

  useEffect(() => {
    return window.electronAPI.voiceInput?.onGlobalShortcutTrigger((payload) => {
      if (disabledRef.current || !editorRef.current || editorRef.current.isDestroyed) return;

      const currentState = voiceInputStateRef.current;
      const liveState = voiceInputGetStateRef.current();
      if (
        isVoiceInputIdleLike(currentState) &&
        isVoiceInputIdleLike(liveState) &&
        !editorRef.current.isFocused
      ) {
        return;
      }
      if (payload?.id) {
        window.electronAPI.voiceInput.claimGlobalShortcutTrigger(payload.id);
      }
      const phase = payload?.phase;
      if (
        (phase === 'tap' || phase === 'end' || phase === 'cancel') &&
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
      if (
        (phase === 'tap' || phase === 'end' || phase === 'cancel') &&
        voiceShortcutSuppressNextReleaseRef.current
      ) {
        voiceShortcutSuppressNextReleaseRef.current = false;
        voiceShortcutStartedFromPressRef.current = false;
        return;
      }
      if (currentState === 'submitting' || currentState === 'refining') return;

      if (phase === 'cancel') {
        voiceShortcutStartedFromPressRef.current = false;
        voiceShortcutStopAfterStartRef.current = false;
        if (liveState === 'listening') {
          void voiceInputCancelRef.current();
        }
        return;
      }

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

  useEffect(() => {
    if (!editor) return;
    const dataOwnerAtTransition = getDataOwnerGeneration();
    latestStorageKeyRef.current = storageKey;
    const prevEditorKey = editorStorageKeyRef.current;
    if (prevEditorKey !== storageKey || !isDataOwnerIdCurrent(editorDataOwnerRef.current)) {
      inlineSkillFromRef.current = null;
    }
    const storageKeyFocusAnchor = document.activeElement;
    if (prevEditorKey === storageKey) {
      storageKeyTransitionRecoveryRef.current = null;
      if (!hasHydratedRef.current && moveDraftOnStorageKeyChangeRef.current) {
        clearSkipDraftMoveOnStorageKeyChange();
      }
      if (storageKey !== undefined) {
        const draft = getComposerDraft(storageKey);
        const draftDocument = draft?.text && tiptapDocHasContent(draft.text) ? draft.text : null;
        if (draftDocument && composerDocIsEmpty(editor.state.doc)) {
          if (editor.isDestroyed) return;
          isRestoringRef.current = true;
          try {
            restoreComposerDocument(editor, normalizeRestoredComposerDraft(draftDocument));
          } finally {
            isRestoringRef.current = false;
          }
        }
      }
      editorStorageKeyRef.current = storageKey;
      storageKeyForDraftRef.current = storageKey;
      editorDataOwnerRef.current = dataOwnerAtTransition;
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
        setVoiceInputDraftDecoration(editor, '', null);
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

    const movedToNextDraft =
      moveDraftOnStorageKeyChangeRef.current &&
      !consumeSkipDraftMoveOnStorageKeyChange() &&
      !pendingStopAndSend &&
      !voiceInputBusyRef.current &&
      prevEditorKey !== undefined &&
      storageKey !== undefined &&
      !dispatchSendInFlightKeysRef.current.has(prevEditorKey) &&
      hasHydratedRef.current &&
      isDataOwnerIdCurrent(editorDataOwnerRef.current) &&
      moveDraftToSession(prevEditorKey, storageKey, isEditorEmpty(editor) ? null : editor.getJSON());
    if (!movedToNextDraft) saveCurrentEditorDraft();
    restoreNextDraft();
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
        markComposerVoiceDictation(sourceKey);
      };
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

  const consumedShortcutFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!shortcutFocusKey || consumedShortcutFocus.current === shortcutFocusKey ||
        !editor || editor.isDestroyed || composerTypingLocked || !editor.isEditable ||
        !hasHydratedRef.current || editorStorageKeyRef.current !== storageKey) return;
    consumedShortcutFocus.current = shortcutFocusKey;
    editor.view.focus();
  }, [shortcutFocusKey, editor, composerTypingLocked, storageKey, composerHydrationGeneration]);

  const focusRequestRef = useRef(focusRequest);
  useEffect(() => {
    if (focusRequestRef.current === focusRequest) return;
    focusRequestRef.current = focusRequest;
    if (focusRequest == null || !editor || editor.isDestroyed || !editor.isEditable || editor.isFocused) return;
    editor.commands.focus();
  }, [editor, focusRequest]);

  const focusedOnOpenEditorRef = useRef<Editor | null>(null);
  useEffect(() => {
    if (!focusOnOpen || disableAutofocus || composerTypingLocked) return;
    if (!editor || editor.isDestroyed || !hasHydratedRef.current) return;
    if (focusedOnOpenEditorRef.current === editor) return;

    const focusAtEndIfNeeded = (): boolean => {
      if (editor.isDestroyed || !editor.isEditable) return false;
      if (editor.isFocused) {
        focusedOnOpenEditorRef.current = editor;
        return true;
      }
      const endSelection = Selection.atEnd(editor.state.doc);
      if (!editor.state.selection.eq(endSelection)) {
        editor.view.dispatch(editor.state.tr.setSelection(endSelection).scrollIntoView());
      } else {
        editor.commands.scrollIntoView();
      }
      if (editor.view.dom.isConnected) {
        editor.view.focus();
      }
      const activeEl = editor.view.dom.ownerDocument.activeElement;
      if (
        editor.isFocused ||
        (activeEl !== null && editor.view.dom.contains(activeEl))
      ) {
        focusedOnOpenEditorRef.current = editor;
        return true;
      }
      return false;
    };

    if (focusAtEndIfNeeded()) return;

    let cancelled = false;
    const frame = window.requestAnimationFrame(() => {
      if (cancelled) return;
      focusAtEndIfNeeded();
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [composerHydrationGeneration, composerTypingLocked, disableAutofocus, editor, focusOnOpen]);

  const [pendingDraftSyncVersion, setPendingDraftSyncVersion] = useState(0);

  useEffect(() => {
    if (!editor || !storageKey) return;
    const dataOwnerAtSubscription = editorDataOwnerRef.current;
    return subscribeComposerDraft(storageKey, (source) => {
      if (!isDataOwnerIdCurrent(dataOwnerAtSubscription)) return;
      const draft = getComposerDraft(storageKey);
      if (!draft) return;
      const nextBrowserComments = [...(draft.browserComments ?? [])];
      browserCommentsRef.current = nextBrowserComments;
      setBrowserComments(nextBrowserComments);
      const draftDocument = normalizeRestoredComposerDraft(draft.text);
      const normalizedDraftText =
        draftDocument && tiptapDocHasContent(draftDocument) ? draftDocument : null;
      const textUnchanged =
        JSON.stringify(normalizedDraftText) ===
        JSON.stringify(composerDocIsEmpty(editor.state.doc) ? null : editor.getJSON());
      if (textUnchanged) {
        if (source === 'local' && (draft.pendingGhostId || draft.focusAtEnd)) {
          setPendingDraftSyncVersion((version) => version + 1);
        }
        if (source === 'local' && !editor.isFocused) editor.commands.focus();
        return;
      }
      isRestoringRef.current = true;
      try {
        if (normalizedDraftText) {
          editor.commands.setContent(normalizedDraftText);
          if (source === 'local') editor.commands.focus('end');
        } else {
          editor.commands.clearContent();
        }
      } finally {
        isRestoringRef.current = false;
      }
      if (source === 'local' && (draft.pendingGhostId || draft.focusAtEnd)) {
        setPendingDraftSyncVersion((version) => version + 1);
      }
    });
  }, [editor, storageKey]);

  useEffect(() => {
    if (!editor || !storageKey || !hasHydratedRef.current || composerTypingLocked || !editor.isEditable) return;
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
  }, [editor, ghostsForCommand, storageKey, deviceLinkDeviceId, remoteHostId, composerTypingLocked, pendingDraftSyncVersion]);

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
  const discardBrowserComments = useCallback(
    (next: BrowserCommentDraftItem[], discarded: BrowserCommentDraftItem[]) => {
      updateBrowserComments(next);
      const urls = discarded
        .map((c) => c.screenshot.url)
        .filter((u): u is string => typeof u === 'string' && u.length > 0);
      if (urls.length > 0) {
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
  const hasPreparedOrPendingAttachments = hasAttachments || hasPendingFiles || folderTransfers.hasPending;
  hasPendingFolderTransfersRef.current = folderTransfers.hasPending;
  composerEmptyForQueueEditRef.current = () => {
    const draftKeyForCheck = storageKeyForDraftRef.current;
    return (
      latestAttachmentsRef.current.length === 0 &&
      !hasPendingFilesRef.current &&
      !hasPendingFolderTransfersRef.current &&
      !waitingForFoldersRef.current &&
      browserCommentsRef.current.length === 0 &&
      voiceDraftTextRef.current.length === 0 &&
      !voiceBusyOnCurrentComposerRef.current &&
      !(draftKeyForCheck && getComposerDraft(draftKeyForCheck)?.quotes?.length)
    );
  };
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

  const paletteAgentKind = runtimeAgentKind ?? agentKind ?? 'claude-code';
  const slashContextReady = !awaitingCreation && (!sessionId || runtimeAgentKind != null || !!pluginEngineSession);
  const slashWorkingDir = sessionId ? initialWorkingDir : workingDir;
  const isRemoteSession = !!remoteHostId;
  const slashOwnerGeneration = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  useEffect(() => setMakePreflight(null), [sessionId, storageKey, slashOwnerGeneration, deviceLinkDeviceId]);
  const slashCommandContextKey = JSON.stringify([
    slashOwnerGeneration.dataOwnerId,
    slashOwnerGeneration.generation,
    slashWorkingDir ?? null,
    slashContextReady,
    paletteAgentKind,
    isRemoteSession,
    sessionId ?? null,
    deviceLinkDeviceId ?? null,
    ...(pluginEngineActive ? ['plugin-engine'] : []),
  ]);
  const slashCommandReuseKey =
    slashContextReady && !window.electronAPI?.hostClientMode
      ? JSON.stringify([
          slashOwnerGeneration.dataOwnerId,
          slashOwnerGeneration.generation,
          slashWorkingDir ?? null,
          paletteAgentKind,
          isRemoteSession,
          deviceLinkDeviceId ?? null,
          ...(pluginEngineActive ? ['plugin-engine'] : []),
        ])
      : undefined;
  const [slashCommandLoadState, setSlashCommandLoadState] = useState<SlashCommandRosterState>({
    contextKey: '',
    status: 'loading',
    commands: EMPTY_SLASH_COMMANDS,
  });
  const [piRuntimeCommandState, setPiRuntimeCommandState] = useState<{
    contextKey: string;
    status: PiPackageCommandRuntimeStatus | null;
  }>({ contextKey: '', status: null });
  const [piRuntimeLoadRevision, setPiRuntimeLoadRevision] = useState(0);
  let activeSlashLoadState = slashCommandLoadState;
  let activePiRuntimeStatus: PiPackageCommandRuntimeStatus | null =
    piRuntimeCommandState.contextKey === slashCommandContextKey
      ? piRuntimeCommandState.status
      : null;
  const readWarmCachedSlashCommands = useCallback(
    () => slashContextReady
      ? peekCachedCommands(
          paletteAgentKind,
          slashWorkingDir,
          {
            contextReady: slashContextReady,
            skipAgentSkills: isRemoteSession,
            ...(pluginEngineActive ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
            sessionId,
            allowManagedPiPackagePreview: !isRemoteSession,
          },
          deviceLinkDeviceId ?? undefined,
        )
      : null,
    [
      slashContextReady,
      paletteAgentKind,
      slashWorkingDir,
      isRemoteSession,
      pluginEngineActive,
      sessionId,
      deviceLinkDeviceId,
    ],
  );
  const warmCachedSlashCommands =
    slashCommandLoadState.contextKey !== slashCommandContextKey
      ? readWarmCachedSlashCommands()
      : null;
  if (warmCachedSlashCommands) {
    activeSlashLoadState = {
      contextKey: slashCommandContextKey,
      ...(slashCommandReuseKey !== undefined ? { reuseKey: slashCommandReuseKey } : {}),
      ownedContextKey: slashCommandContextKey,
      status: 'ready',
      commands: warmCachedSlashCommands.commands,
    };
    activePiRuntimeStatus = warmCachedSlashCommands.piRuntimeStatus ?? null;
  }
  const piRuntimeCommandStatus = activePiRuntimeStatus;
  const reuseSlashCommandRoster = canReuseSlashCommandRoster(
    activeSlashLoadState,
    slashCommandReuseKey,
  );
  const slashCommandsReady = slashContextReady && (
    isSlashCommandRosterReady(activeSlashLoadState, slashCommandContextKey)
    || reuseSlashCommandRoster
  );
  const localClearConfirmed = slashContextReady &&
    isDesktopCommandConfirmed(activeSlashLoadState, slashCommandContextKey, 'clear');
  const mergedCommands =
    activeSlashLoadState.contextKey === slashCommandContextKey || reuseSlashCommandRoster
      ? activeSlashLoadState.commands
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
    (opts?: { forceReload?: boolean; preferWarmCache?: boolean }) => {
      const seq = ++slashCommandLoadSeqRef.current;
      setSlashCommandLoadState((current) =>
        beginSlashCommandRosterLoad(current, slashCommandContextKey, slashCommandReuseKey),
      );
      loadAllCommands(
        paletteAgentKind,
        slashWorkingDir,
        {
          ...opts,
          contextReady: slashContextReady,
          skipAgentSkills: isRemoteSession,
          ...(pluginEngineActive ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
          sessionId,
          allowManagedPiPackagePreview: !isRemoteSession,
          onPiRuntimeStatus: (status) => {
            if (slashCommandLoadSeqRef.current === seq) {
              setPiRuntimeCommandState({ contextKey: slashCommandContextKey, status });
            }
          },
        },
        deviceLinkDeviceId ?? undefined,
      )
        .then((cmds) => {
          if (slashCommandLoadSeqRef.current === seq) {
            setSlashCommandLoadState((current) =>
              completeSlashCommandRosterLoad(
                current,
                slashCommandContextKey,
                cmds,
                slashCommandReuseKey,
              ),
            );
            if (paletteAgentKind === 'pi') setPiRuntimeLoadRevision((revision) => revision + 1);
          }
        })
        .catch(() => {
          if (slashCommandLoadSeqRef.current === seq) {
            setSlashCommandLoadState((current) =>
              failSlashCommandRosterLoad(current, slashCommandContextKey),
            );
            if (paletteAgentKind === 'pi') setPiRuntimeLoadRevision((revision) => revision + 1);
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
      slashCommandReuseKey,
      pluginEngineActive,
    ],
  );
  useEffect(() => {
    piRuntimeRetryRef.current = 0;
  }, [slashCommandContextKey]);
  useEffect(() => {
    const warmCached = slashContextReady ? readWarmCachedSlashCommands() : null;
    if (warmCached) {
      slashCommandLoadSeqRef.current += 1;
      setSlashCommandLoadState((current) =>
        completeSlashCommandRosterLoad(
          current,
          slashCommandContextKey,
          warmCached.commands,
          slashCommandReuseKey,
        ),
      );
      const nextPiStatus = warmCached.piRuntimeStatus ?? null;
      setPiRuntimeCommandState((current) =>
        current.contextKey === slashCommandContextKey && current.status === nextPiStatus
          ? current
          : { contextKey: slashCommandContextKey, status: nextPiStatus },
      );
      return;
    }
    reloadSlashCommands({ preferWarmCache: true });
  }, [
    slashContextReady,
    slashCommandContextKey,
    slashCommandReuseKey,
    reloadSlashCommands,
    readWarmCachedSlashCommands,
  ]);

  useEffect(() => {
    if (deviceLinkDeviceId) return;
    return window.electronAPI.skillhub?.onLocalStateChanged?.(() => {
      invalidateSlashCommandCache({ deviceId: null });
      void reloadSlashCommands({ forceReload: true });
    });
  }, [deviceLinkDeviceId, reloadSlashCommands]);

  useEffect(() => {
    if (deviceLinkDeviceId) return;
    return window.electronAPI.maker.onPiPackagesChanged?.(() => {
      invalidateSlashCommandCache({ deviceId: null });
      reloadSlashCommands({ forceReload: true });
    });
  }, [deviceLinkDeviceId, reloadSlashCommands]);
  useEffect(() => {
    if (deviceLinkDeviceId) return;
    return window.electronAPI.ghosts.onChanged(({ rosterChanged }) => {
      invalidateSlashCommandCache({ deviceId: null });
      reloadSlashCommands(
        rosterChanged || paletteAgentKind !== 'pi' ? { forceReload: true } : undefined,
      );
    });
  }, [deviceLinkDeviceId, paletteAgentKind, reloadSlashCommands]);
  useEffect(() => {
    const roster = buddy
      ? composerSlashCommands.map((command) => {
          const buddyLabel = buddySkillLabel(command, buddy);
          return buddyLabel ? { ...command, buddyLabel } : command;
        })
      : composerSlashCommands;
    setSlashCommandRoster(editor, roster);
  }, [editor, composerSlashCommands, buddy]);
  const isGhostSigil = trigger.kind === 'slash' && trigger.sigil === '$';
  const ghostCommandItems = useMemo(() => {
    if (!isGhostSigil) return [];
    return ghostsForCommand
      .filter((g) => g.enabled && g.manifest.command !== undefined)
      .map((g) => {
        const token = formatGhostCommandToken(g, ghostsForCommand)!;
        const team = typeof g.namespace === 'string' ? ` · ${ghostSourceLabels.team}` : '';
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
  const pluginSkillSetupEntries = pluginSkillSetup?.entries;
  const slashPaletteCommands = useMemo(
    () => {
      const commands = slashCommandsReady && pluginSkillSetupEntries
        ? addPluginSkillSetupCommands(composerSlashCommands, pluginSkillSetupEntries)
        : composerSlashCommands;
      return inlineSkill
        ? commands.filter(cmd => cmd.kind === 'agent-skill' && cmd.source === 'skill')
        : commands;
    },
    [composerSlashCommands, inlineSkill, pluginSkillSetupEntries, slashCommandsReady],
  );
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

  const [atState, setAtState] = useState<AtPanelState>({ kind: 'loading' });
  const latestAtStateRef = useRef(atState);
  const updateAtState = useCallback((next: AtPanelState | ((prev: AtPanelState) => AtPanelState)) => {
    const resolved = typeof next === 'function' ? next(latestAtStateRef.current) : next;
    if (resolved === latestAtStateRef.current) return;
    latestAtStateRef.current = resolved;
    setAtState(resolved);
  }, []);
  const atScanSeqRef = useRef(0);
  const [atRequestSource] = useState(() => crypto.randomUUID());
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
      const normalizedQuery = query?.trim() ?? '';
      if (isRemoteSession) {
        atScanSeqRef.current += 1;
        atLastScanQueryRef.current = normalizedQuery;
        updateAtState(EMPTY_AT_STATE);
        return;
      }
      const remoteDeviceId =
        deviceLinkDeviceId ?? (sessionId ? getSessionDeviceId(sessionId) : undefined);
      if (isSharedTaskPeer(remoteDeviceId)) {
        atScanSeqRef.current += 1;
        atLastScanQueryRef.current = normalizedQuery;
        updateAtState(EMPTY_AT_STATE);
        return;
      }
      if (remoteDeviceId && !workingDir?.trim() && !normalizedQuery) {
        atScanSeqRef.current += 1;
        atLastScanQueryRef.current = normalizedQuery;
        updateAtState(EMPTY_AT_STATE);
        return;
      }
      const seq = reservedSeq ?? ++atScanSeqRef.current;
      if (atScanSeqRef.current !== seq) return;
      const preservePreviousItems = reservedSeq !== undefined && !!normalizedQuery;
      const scanOwner = getDataOwnerGeneration();
      const includeLocalContext = !remoteDeviceId;
      const cachedBase = !normalizedQuery
        ? peekCachedAtBaseScan(workingDir ?? '', paletteAgentKind, remoteDeviceId, includeLocalContext, scanOwner)
        : null;
      atLastScanQueryRef.current = normalizedQuery;
      updateAtState((prev) => {
        if (prev.kind === 'ready' && normalizedQuery) {
          return prev.searching ? prev : { ...prev, searching: true };
        }
        if (cachedBase) {
          if (prev.kind === 'ready' && prev.searching && prev.items === cachedBase.items) return prev;
          return {
            kind: 'ready',
            items: cachedBase.items,
            warning: cachedBase.error,
            truncated: cachedBase.truncated,
            searching: true,
          };
        }
        return prev.kind === 'loading' ? prev : { kind: 'loading' };
      });
      scanAtResources(
        workingDir ?? '',
        paletteAgentKind,
        normalizedQuery ? 2000 : AT_MENTION_EMPTY_WORKSPACE_SCAN_CAP,
        normalizedQuery || undefined,
        remoteDeviceId,
        {
          requestSource: atRequestSource,
          sessionId,
          includeLocalContext,
          includeTaskHistory: !!normalizedQuery,
          unnamedLabel: t('ccAgent.common.unnamedSession'),
          onPartial: (partial) => {
            if (atScanSeqRef.current !== seq || !partial.success) return;
            updateAtState((prev) => ({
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
            if (!cachedBase) {
              updateAtState({ kind: 'error', message: res.error ?? 'scan failed' });
            } else {
              updateAtState({
                kind: 'ready',
                items: cachedBase.items,
                warning: cachedBase.error,
                truncated: cachedBase.truncated,
              });
            }
            return;
          }
          if (!normalizedQuery) {
            rememberAtBaseScan(workingDir ?? '', paletteAgentKind, remoteDeviceId, includeLocalContext, res, scanOwner);
          }
          updateAtState({
            kind: 'ready',
            items: res.items,
            warning: res.error,
            truncated: res.truncated,
          });
        })
        .catch((err: unknown) => {
          if (atScanSeqRef.current !== seq) return;
          const m = err instanceof Error ? err.message : String(err);
          updateAtState({ kind: 'error', message: m });
        });
    },
    [workingDir, paletteAgentKind, isRemoteSession, sessionId, deviceLinkDeviceId, atRequestSource, t, updateAtState],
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

  const effectiveAt = resolveComposerAtActivation({
    typed: trigger.kind === 'at' ? { from: trigger.from, query: trigger.query } : null,
    syntheticAnchor: syntheticAtAnchor,
    syntheticQuery: syntheticAtQuery,
  });
  const atQuery =
    effectiveAt?.activation === 'synthetic' ? atPanelSearch : (effectiveAt?.query ?? '');

  const runNewGoalAction = useCallback(() => {
    const activeEditor = editorRef.current;
    const draftText =
      activeEditor && !activeEditor.isDestroyed
        ? serializeEditorContent(activeEditor).text.trim()
        : '';
    if (inSessionGoalEnabled) {
      openSessionGoalDialog(draftText);
      return;
    }
    onNewGoal?.(draftText, {
      hasExcludedAttachments:
        latestAttachmentsRef.current.length > 0 ||
        hasPendingFiles ||
        folderTransfers.hasPending ||
        browserCommentsRef.current.length > 0,
    });
  }, [folderTransfers.hasPending, hasPendingFiles, inSessionGoalEnabled, onNewGoal, openSessionGoalDialog]);

  const composerSuggestionActions = useMemo<ComposerSuggestionAction[]>(() => {
    const actions: ComposerSuggestionAction[] = [];
    if (localAttachmentPickerEnabled) {
      actions.push({
        id: 'attach-files',
        label: t('extraDirs.addFiles'),
        disabled: composerMutationLocked,
        run: () => suggestionFileInputRef.current?.click(),
      });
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
      if (collaboration.onOpenTeamProgress) {
        actions.push({
          id: 'collaboration-team-progress',
          label: t('orca.teamProgress.title'),
          run: collaboration.onOpenTeamProgress,
        });
      }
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
        ...resourceSearchKeys(bot.name, bot.id),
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

  useEffect(() => {
    if (!effectiveAt) return;
    runAtScan(atQuery);
  }, [effectiveAt?.activation, effectiveAt?.from, runAtScan, workingDir]);

  const [slashFocus, setSlashFocus] = useState(0);
  const [inlineFocus, setInlineFocus] = useState<{ name: string; keyboard: boolean } | null>(null);
  const focusedSlashIndex = inlineSkill
    ? inlineFocus ? filteredCommands.findIndex(command => command.name === inlineFocus.name) : -1
    : slashFocus;
  const inlineFrom = inlineSkill ? trigger.from : null;
  const inlineQuery = inlineSkill ? trigger.query : null;
  useEffect(() => {
    if (inlineFocus !== null) setInlineFocus(null);
  }, [inlineFrom, inlineQuery]);
  const [atFocus, setAtFocus] = useState(0);

  const validSlashFocus =
    slashFocus >= filteredCommands.length ||
    (filteredCommands[slashFocus] && isSlashCommandUnavailable(filteredCommands[slashFocus]))
      ? firstAvailableSlashCommandIndex(filteredCommands)
      : slashFocus;
  if (validSlashFocus !== slashFocus) setSlashFocus(validSlashFocus);
  const validAtFocus =
    atFocus >= filteredAt.length ||
    (filteredAt[atFocus] && isComposerSuggestionEntryDisabled(filteredAt[atFocus]))
      ? firstEnabledSuggestionIndex(filteredAt)
      : atFocus;
  if (validAtFocus !== atFocus) setAtFocus(validAtFocus);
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
    updateAtState((prev) => (prev.kind === 'ready' && !prev.searching ? { ...prev, searching: true } : prev));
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

  const [suppressedSlashAt, setSuppressedSlashAt] = useState<number | null>(null);
  const [suppressedAtAt, setSuppressedAtAt] = useState<number | null>(null);
  useEffect(() => {
    if (trigger.kind === 'none') {
      if (suppressedSlashAt !== null) setSuppressedSlashAt(null);
      if (suppressedAtAt !== null) setSuppressedAtAt(null);
      return;
    }
    if (trigger.kind === 'slash' && suppressedSlashAt !== null && suppressedSlashAt !== trigger.from) {
      setSuppressedSlashAt(null);
    }
    if (trigger.kind === 'at' && suppressedAtAt !== null && suppressedAtAt !== trigger.from) {
      setSuppressedAtAt(null);
    }
  }, [trigger, suppressedSlashAt, suppressedAtAt]);

  const slashTriggered = trigger.kind === 'slash' && suppressedSlashAt !== trigger.from;
  const slashOpen = slashTriggered && !inlineSkill;
  const paletteOpen = slashTriggered && (!inlineSkill || filteredCommands.length > 0);
  const typedAtOpen =
    effectiveAt?.activation === 'typed' && !isRemoteSession && suppressedAtAt !== effectiveAt.from;
  const syntheticAtOpen = effectiveAt?.activation === 'synthetic';
  const atOpen = typedAtOpen || syntheticAtOpen;
  composerMenuOpenRef.current = paletteOpen || atOpen;

  const closeAtPanel = useCallback(() => {
    if (effectiveAt?.activation === 'typed') {
      setSuppressedAtAt(effectiveAt.from);
    } else {
      setSyntheticAtAnchor(null);
    }
  }, [effectiveAt, setSyntheticAtAnchor]);

  useEffect(() => {
    if (!slashOpen) return;
    reloadSlashCommands(
      deviceLinkDeviceId != null || paletteAgentKind !== 'pi' ? { forceReload: true } : undefined,
    );
  }, [deviceLinkDeviceId, paletteAgentKind, slashOpen, reloadSlashCommands]);
  useEffect(() => {
    if (!slashTriggered) {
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
    piRuntimeLoadRevision,
    reloadSlashCommands,
    sessionId,
    slashTriggered,
  ]);

  const panelBridgeRef = useRef<{
    captureKey: (e: KeyboardEvent) => boolean;
  } | null>(null);

  useEffect(() => {
    const moveSlashFocus = (delta: 1 | -1) => {
      if (!inlineSkill) {
        setSlashFocus((i) => nextAvailableSlashCommandIndex(filteredCommands, i, delta));
        return;
      }
      const start = focusedSlashIndex < 0 && delta === -1 ? 0 : focusedSlashIndex;
      const command = filteredCommands[nextAvailableSlashCommandIndex(filteredCommands, start, delta)];
      if (command) setInlineFocus({ name: command.name, keyboard: true });
    };
    panelBridgeRef.current = {
      captureKey: (e) => {
        const key = resolveComposerSuggestionKey(e);
        if (
          key === 'Enter' && inlineSkill && inlineFocus?.keyboard &&
          focusedSlashIndex < 0 && suppressedSlashAt !== trigger.from
        ) {
          setInlineFocus(null);
          return true;
        }
        if (!paletteOpen && !atOpen) return false;
        switch (key) {
          case 'ArrowDown':
            if (paletteOpen && filteredCommands.length > 0) {
              moveSlashFocus(1);
              return true;
            }
            if (atOpen && filteredAt.length > 0) {
              setAtFocus((i) => nextEnabledSuggestionIndex(filteredAt, i, 1));
              return true;
            }
            return false;
          case 'ArrowUp':
            if (paletteOpen && filteredCommands.length > 0) {
              moveSlashFocus(-1);
              return true;
            }
            if (atOpen && filteredAt.length > 0) {
              setAtFocus((i) => nextEnabledSuggestionIndex(filteredAt, i, -1));
              return true;
            }
            return false;
          case 'Enter':
          case 'Tab':
            if (paletteOpen) {
              if (inlineSkill && e.key === 'Enter' && !inlineFocus?.keyboard) return false;
              if (inlineSkill && key === 'Tab' && (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey)) return false;
              const focusedCommand = filteredCommands[
                focusedSlashIndex < 0 ? firstAvailableSlashCommandIndex(filteredCommands) : focusedSlashIndex
              ];
              if (!focusedCommand) {
                if (trigger.kind === 'slash') setSuppressedSlashAt(trigger.from);
                return true;
              }
              if (isSlashCommandUnavailable(focusedCommand)) {
                if (inlineSkill) moveSlashFocus(1);
                else setSlashFocus(firstAvailableSlashCommandIndex(filteredCommands));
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
            if (paletteOpen && trigger.kind === 'slash') {
              setSuppressedSlashAt(trigger.from);
              return true;
            }
            if (atOpen) {
              closeAtPanel();
              return true;
            }
            return false;
          case 'Backspace':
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
      if (trigger.inlineSkill) {
        if (cmd.kind !== 'agent-skill' || cmd.source !== 'skill') return;
        const current = detectTrigger(editor.state, slashBuddyNameRef.current, inlineSkillFromRef.current);
        if (current.kind !== 'slash' || !current.inlineSkill || current.from !== from || current.query !== trigger.query) return;
        editor.chain().focus().command(({ tr }) => {
          tr.insertText(` /${cmd.name} `, from, tr.selection.from);
          return true;
        }).run();
        return;
      }
      if (cmd.name.startsWith('plugin-completion:')) {
        const choice = pluginSlashChoices.find(choice => choice.command === cmd);
        if (!choice || !canInsertPluginCompletion(from, trigger.query, pluginCompletionKey)) return;
        const inserted = editor.chain().focus().command(({ tr }) => {
          tr.insertText(choice.item.insertText, from, editor.state.selection.from); return true;
        }).run();
        if (inserted) cancelledInitialSubmitKeyRef.current = storageKeyForDraftRef.current;
        setSuppressedSlashAt(from);
        return;
      }
      const replacementNames = commandPaletteReplacementNames(cmd);
      const buddyLabel = buddySkillLabel(cmd, slashPaletteBuddy);
      if (buddyLabel) replacementNames.push(buddyLabel);
      const editedEnd = trigger.sigil === '/' ? getEditedSlashCommandEnd(editor.state, from) : undefined;
      const editedEndWithSpace = editedEnd !== undefined &&
        editor.state.doc.textBetween(editedEnd, Math.min(editedEnd + 1, editor.state.doc.content.size)) === ' '
        ? editedEnd + 1
        : editedEnd;
      const runEnd = editedEndWithSpace ?? resolveSlashCommandRunEnd(
        editor.state.doc,
        from,
        trigger.query,
        replacementNames,
      );
      const setupSkillName = pluginSkillSetupName(cmd);
      if (setupSkillName) {
        if (trigger.sigil !== '/' || !pluginSkillSetup) return;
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
            tr.replaceWith(from, runEnd, editor.schema.text(`$${cmd.name} `));
          } else {
            replaceSlashCommandRunWithText(tr, editor.schema, from, runEnd, cmd.name);
            if (window.electronAPI.hostClientMode && from === 1 && isWindowSlashCommand(cmd.name))
              selectWindowSlashCommand(tr, cmd);
          }
          return true;
        })
        .run();
      if (applied) cancelledInitialSubmitKeyRef.current = storageKeyForDraftRef.current;
      if (applied && planModeCommandConsumed) {
        planModeEntry?.onToggle(!planModeEntry.enabled);
      }
    },
    [editor, planModeCommandAvailable, planModeEntry, pluginSkillSetup, trigger, pluginSlashChoices, pluginCompletionKey, slashPaletteBuddy],
  );

  const resolveEffectiveAtRange = useCallback((names: string[]): { from: number; to: number } | null => {
    if (!editor || !effectiveAt) return null;
    const { from } = effectiveAt;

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
        path: selectedItem.type === 'agent' ? selectedItem.name : selectedItem.relPath,
        ...(selectedItem.type === 'plugin-resource' && selectedItem.sourceLabel
          ? { sourceLabel: selectedItem.sourceLabel }
          : {}),
        ...(selectedItem.type === 'plugin-resource' && selectedItem.description
          ? { sourceDescription: selectedItem.description }
          : {}),
      };
      if (selectedItem.type === 'agent') {
        attrs.path = selectedItem.relPath;
      } else if (selectedItem.type === 'session') {
        attrs.label = sanitizeSessionChipTitle(selectedItem.name);
        attrs.titled = true;
      }
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          const node = editor.schema.nodes.mentionChip.create(attrs);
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

  const dispatchSendInFlightKeysRef = useRef(new Set<string>());
  const dispatchSendClearedKeysRef = useRef(new Set<string>());
  const dispatchSendRef = useRef<(deliveryMode?: MessageDeliveryMode) => void | Promise<void>>(
    () => {},
  );
  const bindReviewAction = useCallback(() => {
    if (!sessionId || deviceLinkDeviceId || !window.electronAPI.hostClientMode) return null;
    const owner = getDataOwnerGeneration();
    const { dataOwnerId, generation } = owner;
    if (!dataOwnerId) return null;
    return (sourceSessionId: string) => sourceSessionId === sessionId && isDataOwnerGenerationCurrent(owner)
      ? window.electronAPI.maker.captureReviewAction(sessionId, dataOwnerId, generation)
      : null;
  }, [sessionId, deviceLinkDeviceId]);
  const dispatchSend = useCallback(
    async (deliveryMode: MessageDeliveryMode = 'queue', captureReviewAction = bindReviewAction()) => {
      if (!editor) return;
      if (makePreflight) return;
      if (disabled || sendBlocked || sessionModelLoading) return;
      if ((folderTransfers.hasPending || waitingForFoldersRef.current) &&
          (!(await waitForFolders()) || editor.isDestroyed)) return;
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
      const editorOwnsSourceAtStart = editorOwnsSourceDraft({
        editorDestroyed: editor.isDestroyed,
        editorStorageKey: storageKeyForDraftRef.current,
        sourceStorageKey,
      });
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
      turnGenRef.current += 1;
      showRecommendationRef.current = false;
      if (sourceSessionId) dismissPromptRecommendation(sourceSessionId);
      const lockCurrentComposer =
        !optimisticallyClearRemoteComposer && storageKeyForDraftRef.current === sourceStorageKey;
      if (lockCurrentComposer) {
        captureSendFocusForRestore();
        setSendDispatchInFlight(true);
      }
      try {
        let serializedContent = serializedAtClick;
        let frozenVoiceSend = frozenVoiceSendRef.current;
        let frozenVoiceTextApplied = false;
        if (!serializedContent) {
          if (sourceSessionId && hasPendingAgentSwitchOperation(sourceSessionId)) return;
          const editorOwnsSource = editorOwnsSourceDraft({
            editorDestroyed: editor.isDestroyed,
            editorStorageKey: storageKeyForDraftRef.current,
            sourceStorageKey,
          });
          if (editorOwnsSource) {
            let hasMentionChip = false;
            editor.state.doc.descendants((node) => {
              if (node.type.name === 'mentionChip') hasMentionChip = true;
              return !hasMentionChip;
            });
            if (hasMentionChip) await resolveSessionMessageReferencesForSend(editor);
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
            frozenVoiceTextApplied = Boolean((refined || submitted).trim());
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
        const voiceDictation = frozenVoiceTextApplied || hasComposerVoiceDictation(sourceStorageKey);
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
          const submittedDoc = editor.state.doc;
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
            const clearSubmittedDraft = () => {
              if (
                !isMakeSourceCurrent() ||
                currentSessionIdRef.current !== sourceSessionId ||
                editor.state.doc !== submittedDoc ||
                latestAttachmentsRef.current.length ||
                browserCommentsRef.current.length ||
                (sourceStorageKey && getComposerDraft(sourceStorageKey)?.quotes?.length)
              ) return;
              isRestoringRef.current = true;
              try {
                editor.commands.clearContent(true);
              } finally {
                isRestoringRef.current = false;
              }
              historyIndexRef.current = -1;
              hydratedHistoryDocumentRef.current = null;
              draftRef.current = null;
              if (sourceStorageKey) clearComposerDraft(sourceStorageKey, { reason: 'sent' });
            };
            if (makeResult.kind === 'started') clearSubmittedDraft();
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
                onOpenChange: (open, result) => {
                  if (open) return;
                  if (result === 'created') clearSubmittedDraft();
                  setMakePreflight(null);
                },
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
              clearComposerDraft(sourceStorageKey, { reason: 'sent' });
            }
          }
          return;
        }
        const text = formatBrowserCommentsForSend(commentsForSend, editorText);
        if (!text && attachmentsForSend.length === 0) return;

        if (remoteSendShouldWait) {
          waitForRemoteModels(deliveryMode);
          return;
        }
        if (remoteModelListBlocked) {
          if (remoteModelListStatus === 'error' || (sshCodexHostId && sshCodexProviders.status === 'error')) {
            toast.error(t('newChat.modelSelector.remoteLoadFailed'));
          } else {
            toast.warning(t('newChat.modelSelector.remoteLoading'));
          }
          return;
        }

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

        if (
          enforceConnectedSourceGate && !canAttemptBaselineRecovery &&
          currentModelAgentKind && !sendRoutesOwnModel && !managedSourceRecovery &&
          !(deviceLinkDeviceId && remoteProviders.unsupported)
        ) {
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

        const commentScreenshots = commentsForSend
          .filter(hasBrowserCommentScreenshot)
          .map((c) => c.screenshot);
        const filesToSend =
          attachmentsForSend.length > 0 || commentScreenshots.length > 0
            ? [...attachmentsForSend, ...commentScreenshots]
            : undefined;
        const mentionsToSend = mentions.length > 0 ? mentions : undefined;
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
          documentBeforeOptimisticClear = editor.getJSON();
          attachmentsBeforeOptimisticClear = [...latestAttachmentsRef.current];
          commentsBeforeOptimisticClear = [...browserCommentsRef.current];
        }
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
        const mayClearLocalHistory =
          sourceSessionId && !deviceLinkDeviceId && !remoteHostId && !getSessionDeviceId(sourceSessionId) &&
          !window.electronAPI.hostClientMode && !builtInSkillIntent && /^\/clear(?:\s|$)/i.test(routedText);
        const paletteClearsLocalHistory = mayClearLocalHistory &&
          localClearConfirmed && currentModelAgentKind === paletteAgentKind &&
          (paletteAgentKind !== 'pi' || piRuntimeCommandStatus === 'loaded');
        let localClearResolution: boolean | undefined = paletteClearsLocalHistory || undefined;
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
        let sourceComposerCleared = false;
        const clearSentComposer = (options?: { preserveNewerContent?: boolean }) => {
          if (options?.preserveNewerContent && sourceComposerCleared && !optimisticallyClearRemoteComposer) return;
          const editorOwnsSource = editorOwnsSourceDraft({
            editorDestroyed: editor.isDestroyed,
            editorStorageKey: storageKeyForDraftRef.current,
            sourceStorageKey,
          });
          const isCurrentComposer =
            latestStorageKeyRef.current === sourceStorageKey && editorOwnsSource;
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
              if (!options?.preserveNewerContent) {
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
                if (sourceStorageKey) clearComposerDraft(sourceStorageKey, { reason: 'sent' });
                sourceComposerCleared = true;
                return;
              }
            }
            if (!options?.preserveNewerContent || !sourceStorageKey) {
              if (sourceStorageKey) clearComposerDraft(sourceStorageKey, { reason: 'sent' });
              return;
            }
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
            clearFiles();
            latestAttachmentsRef.current = next.attachments.length > 0
              ? restoreFiles(next.attachments)
              : [];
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
          isRestoringRef.current = true;
          try {
            editor.commands.clearContent(true);
          } finally {
            isRestoringRef.current = false;
          }
          clearFiles();
          latestAttachmentsRef.current = [];
          browserCommentsRef.current = [];
          setBrowserComments([]);
          historyIndexRef.current = -1;
          hydratedHistoryDocumentRef.current = null;
          draftRef.current = null;
          if (sourceStorageKey) clearComposerDraft(sourceStorageKey, { reason: 'sent' });
          sourceComposerCleared = true;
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
          if (localClearResolution && isCurrentComposer) draftSaveSchedulerRef.current?.flush();
          const liveDraft = isCurrentComposer
            ? {
                text: isEditorEmpty(editor) ? null : editor.getJSON(),
                attachments: latestAttachmentsRef.current,
                browserComments: browserCommentsRef.current,
              }
            : undefined;
          if (localClearResolution && (
            draftHasContent(liveDraft) ||
            (isCurrentComposer
              ? draftHasContent(getComposerDraft(sourceStorageKey))
              : hasDraftAfterPendingSaves(sourceStorageKey)) ||
            hasPendingDraftAttachments(sourceStorageKey)
          )) return;
          const restoreAfterCurrent = mayClearLocalHistory && localClearResolution === undefined;
          if (restoreAfterCurrent && !isCurrentComposer) flushDraft(sourceStorageKey);
          const recoveryOptions = recoveryBatch ? { recoveryBatch } : undefined;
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
            liveDraft,
            restoreAfterCurrent ? { ...recoveryOptions, textAfterCurrent: true } : recoveryOptions,
          );
          sourceComposerCleared = false;
          if (voiceDictation && restored.text && tiptapDocHasContent(restored.text)) {
            markComposerVoiceDictation(sourceStorageKey);
          }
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
          if (restored.attachments.length > 0) {
            latestAttachmentsRef.current = restoreFiles(restored.attachments);
          } else {
            restoreFiles(restored.attachments);
          }
          const restoredComments = [...(restored.browserComments ?? [])];
          browserCommentsRef.current = restoredComments;
          setBrowserComments(restoredComments);
        };
        const onRemoteOptimisticFailure = optimisticallyClearRemoteComposer
          ? (clientId: string, error?: unknown) => {
              if (isRemoteOptimisticSessionPurgedError(error)) {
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
            optimisticComposerRestored = false;
            clearSentComposer({ preserveNewerContent: true });
          } else {
            clearSentComposer({ preserveNewerContent: true });
          }
          sourceComposerCleared = true;
          markRecentPluginUsage();
        };
        const restoreRemoteComposerAndRelease = () => {
          try {
            if (sourceSessionId) restoreOptimisticallyClearedComposer();
          } finally {
            releaseRemoteComposerTransition();
          }
        };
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

            if (!runtimeSettled) {
              toast.error(t('newChat.chatInput.effortRuntimeDirty'));
              restoreRemoteComposerAndRelease();
              return;
            }
            if (coordinator.isRuntimeDirty(sessionId)) {
              toast.error(t('newChat.chatInput.effortRuntimeDirty'));
              restoreRemoteComposerAndRelease();
              return;
            }
            effortForSend = coordinator.getCommittedEffort(sessionId) ?? sendEffort;
          }
          clearComposerTypingActivity();
          localClearResolution = undefined;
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
              ...(captureReviewAction ? { captureReviewAction } : {}),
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
              ...(voiceDictation ? { voiceDictation: true } : {}),
              ...(agentReferences.length > 0 ? { agentReferences } : {}),
              ...(pastedTextRanges.length > 0 ? { pastedTextRanges } : {}),
              slashCommandRanges,
              ...(selectedSlashCommand ? { selectedSlashCommand } : {}),
              ...(usedGhost ? { onAccepted: markRecentPluginUsage } : {}),
              ...(onRemoteOptimisticFailure ? { onRemoteOptimisticFailure } : {}),
              onDeferredAccepted,
              onLocalClearResolved: (localClear) => { localClearResolution = localClear; },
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
      makePreflight,
      bindReviewAction,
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
      remoteSendShouldWait,
      waitForRemoteModels,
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
      localClearConfirmed,
      paletteAgentKind,
      piRuntimeCommandStatus,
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
      sendBlocked ||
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
      const unavailableAttachment = parseAttachmentSourceUnavailable(extractIpcError(error));
      toast.error(
        isAnnotationBurnInError(error)
          ? t('chat.media.annotateBurnFailedNotSaved')
          : unavailableAttachment
            ? `${unavailableAttachment.name ? t('chat.errorBanner.attachmentSourceUnavailableNamed', { name: unavailableAttachment.name }) : t('chat.errorBanner.attachmentSourceUnavailable')}\n${t('chat.errorBanner.attachmentSourceUnavailableRecovery')}`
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
    sendBlocked,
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
      const sendRun = (async () => {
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
          const captureReviewAction = bindReviewAction();
          const cancelCount = voiceCancelCountRef.current;
          const stopAndSend = (async () => {
            try {
              await handleVoiceInputStop({ waitForRefinement: true });
            } catch {
              return;
            }
            if (voiceCancelCountRef.current !== cancelCount) {
              if (frozenVoiceSendRef.current?.kind === 'send') {
                frozenVoiceSendRef.current = null;
              }
              return;
            }
            await dispatchSend(deliveryMode, captureReviewAction);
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
      })();
      if (storageKey) registerPendingComposerSend(storageKey, sendRun);
      await sendRun;
    },
    [
      acceptPromptRecommendation,
      bindReviewAction,
      dispatchSend,
      editor,
      handleVoiceInputStop,
      hasPreparedOrPendingAttachments,
      queueEditActive,
      storageKey,
      submitQueueEdit,
      voiceBusyOnCurrentComposer,
      voiceInput.draftText,
      voiceInput.isBusy,
      voiceInput.isListening,
    ],
  );
  const handleDefaultSend = useCallback(
    () => handleClickSend(defaultDeliveryMode),
    [handleClickSend, defaultDeliveryMode],
  );
  useEffect(() => {
    voiceInputStopAndSendRef.current = handleClickSend;
    composerSubmitRequestSendRef.current = handleDefaultSend;
  }, [handleClickSend, handleDefaultSend]);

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

  const effortByModelRef = useRef<Map<string, Effort>>(new Map());
  const effortChangeCoordinatorRef = useRef(getEffortChangeCoordinator());
  const localRuntimeSwitchSeqBySessionRef = useRef(new Map<string, number>());

  useLayoutEffect(() => {
    if (!sessionId || initialEffort === undefined) return;
    if (deviceLinkDeviceId ?? getSessionDeviceId(sessionId)) return;
    effortChangeCoordinatorRef.current.adoptExternalEffort(
      sessionId,
      initialEffort ?? '',
      (targetSessionId, effort) => window.electronAPI.maker.setEffort(targetSessionId, effort),
    );
  }, [deviceLinkDeviceId, initialEffort, sessionId]);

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

  const resolveModelEfforts = useCallback(
    (
      modelId: string,
      providerId?: string | null,
      targetAgentKind?: AgentKind,
    ): { efforts: readonly Effort[]; defaultEffort: Effort | null } => {
      if (catalogDeviceId) {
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

  const modelFastSupported = useCallback(
    (targetModelId: string, providerId: string | null, fastMode?: boolean | 'ultrafast'): boolean =>
      resolveFastSupported({
        deviceId: catalogDeviceId,
        deviceProviders: remoteProviders.providers,
        localProviders: providers,
        capabilities:
          (currentModelAgentKind === 'codex'
            ? codexCaps.capabilities
            : currentModelAgentKind === 'pi'
              ? piCaps.capabilities
              : ccCaps.capabilities) ??
          (currentModelAgentKind ? getCachedCapabilities?.(currentModelAgentKind, catalogDeviceId) ?? null : null),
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
        agentKind?: AgentKind;
        markModelChoice?: boolean;
        catalogAgentDeviceId?: string | null;
        agentDeviceName?: string | null;
        selectDraftAgent?: boolean;
      } = {},
    ) => {
      const agentKind = opts.agentKind ?? currentModelAgentKind;
      if (!sessionId || !agentKind || !modelId || sshCodexHostId) return;
      const activeProviderId =
        opts.activeProviderId !== undefined ? opts.activeProviderId : selectedProviderId;
      const memoryProviderId =
        opts.memoryProviderId !== undefined ? opts.memoryProviderId : effectiveSourceId;
      const remoteDeviceId =
        opts.remoteDeviceId ?? getSessionDeviceId(sessionId) ?? deviceLinkDeviceId;
      const catalogAgentDeviceId = opts.catalogAgentDeviceId !== undefined ? opts.catalogAgentDeviceId : agentDeviceId;
      if (catalogAgentDeviceId) {
        rememberCatalogModelPrefs(
          catalogAgentDeviceId,
          agentKind,
          memoryProviderId,
          modelId,
          patch,
          taskComputerModelMemory,
        );
        writeAgentDeviceModelPrefs({
          agentDeviceId: catalogAgentDeviceId,
          agentDeviceName: opts.agentDeviceName !== undefined ? opts.agentDeviceName : agentDeviceName,
          agent: agentKind,
          providerId: activeProviderId,
          modelId,
          patch,
          remoteDeviceId: remoteDeviceId ?? undefined,
          remoteAccepts: hostAcceptsNewMakerAgentDevicePref,
          markModelChoice: opts.markModelChoice === true,
        }, {
          invoke: (deviceId, channel, args) => window.electronAPI.deviceLink.invoke(deviceId, channel, args),
          warn: (message, error) => log.warn(message, error),
        });
        return;
      }
      const { markModelChoice, modelOnly, sourceUnknown, selectsDraftAgent, taskProviderId, draftProviderId } =
        resolveTaskModelSwitchDraftWrite({
          requestedMarkModelChoice: opts.markModelChoice === true,
          agentKind,
          currentAgentKind: currentModelAgentKind,
          activeProviderId,
          memoryProviderId,
          effectiveSourceId,
          initialProviderId,
          requestedSelectDraftAgent: opts.selectDraftAgent,
        });
      if (!remoteDeviceId) {
        const vendor = agentKind === 'codex' ? 'codex' : agentKind === 'pi' ? 'pi' : 'cc';
        if (selectsDraftAgent) {
          patchVendorPrefs(vendor, {
            model: modelId,
            providerId: activeProviderId ?? null,
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          }, { selectVendor: true });
        } else if (modelOnly) {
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
          const persistPrefs = markModelChoice
            ? patchVendorPrefs
            : patchVendorPrefsPreservingModelChoice;
          persistPrefs(vendor, {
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
      if (sourceUnknown) return;
      window.electronAPI.deviceLink
        .invoke(remoteDeviceId, 'maker:apply-new-maker-draft-pref', [
          {
            agent: agentKind,
            providerId: activeProviderId ?? '',
            modelId,
            active: true,
            markModelChoice,
            ...(modelOnly && taskProviderId && !selectsDraftAgent ? { taskProviderId } : {}),
            ...(selectsDraftAgent ? { selectDraftAgent: true } : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
          },
        ])
        .catch((err) => {
          log.warn('session draft model preference sync failed:', err);
        });
    },
    [sessionId, deviceLinkDeviceId, agentDeviceId, agentDeviceName, hostAcceptsNewMakerAgentDevicePref, taskComputerModelMemory, currentModelAgentKind, selectedProviderId, effectiveSourceId, initialProviderId, sshCodexHostId, localProviders.providers],
  );

  const syncRelocatedModelPrefs = useCallback(
    (
      relocateTo: string | null,
      agentKind: AgentKind,
      providerId: string | null | undefined,
      modelId: string,
      patch: { effort?: Effort; fast?: boolean | 'ultrafast' },
    ) => {
      syncSessionDraftModelPrefs(modelId, patch, relocatedDraftPrefSyncOptions({
        relocateTo,
        agentKind,
        providerId,
        remoteDeviceId: deviceLinkDeviceId ?? undefined,
        agentDeviceName: relocateTo
          ? remoteAgentDevices?.find((device) => device.deviceId === relocateTo)?.name ?? null
          : null,
      }));
    },
    [syncSessionDraftModelPrefs, deviceLinkDeviceId, remoteAgentDevices],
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
            modelSwitchErrorText(err, t, 'newChat.chatInput.remoteSwitchFailed'),
          );
        }
        return false;
      }
    },
    [onFastModeChange, t],
  );

  const handleFastModeChange = useCallback(
    async (
      enabled: boolean | 'ultrafast',
      modelId = activeModel,
      effort = activeEffort,
      syncDraft = true,
      memoryProviderId = effectiveSourceId,
    ): Promise<boolean> => {
      if (settingsLocked) return false;
      const intent = sessionId ? builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId)) : null;
      if (intent && (intent.target === 'pi' || intent.target !== runtimeAgentKind ||
          (intent.agentDeviceId !== undefined && intent.agentDeviceId !== agentDeviceId))) {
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
      const ownerAtChange = getDataOwnerGeneration();
      const persisted = await persistFastModeChange(enabled, {
        remoteDeviceId: sourceRemoteDeviceId,
      });
      if (!persisted) return false;
      if (!isDataOwnerGenerationCurrent(ownerAtChange)) return true;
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
      runtimeAgentKind,
      agentDeviceId,
    ],
  );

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
      if (remoteHostId && runtimeAgentKind === 'codex' && !requireDestructiveConfirmation) return true;
      const agentStatus = makerChatStore.getSnapshot(sessionId).agentStatus;
      const contextTokens = requireDestructiveConfirmation
        ? verifiedContextTokens
        : (verifiedContextTokens ?? agentStatus.contextTokens);
      const remoteDeviceId = sourceRemoteDeviceId ?? getSessionDeviceId(sessionId) ?? undefined;
      const currentRouteAgentKind = runtimeAgentKind ?? currentModelAgentKind;
      const currentRouteProviderId =
        activeModel && currentRouteAgentKind
          ? effectiveSourceIdForModel(
              providers,
              effectiveSourceId,
              activeModel,
              currentRouteAgentKind,
            )
          : null;
      const catalogCurrentContextWindow =
        !(Number.isFinite(agentStatus.contextWindow) && agentStatus.contextWindow > 0) &&
        activeModel &&
        currentRouteAgentKind &&
        currentRouteProviderId
          ? resolveProviderModelContextWindow({
              providers,
              providerId: currentRouteProviderId,
              modelId: activeModel,
              agentKind: currentRouteAgentKind,
              ...(remoteDeviceId || remoteHostId ? { effectiveWindow: false } : {}),
            })
          : undefined;
      const currentContextWindow =
        Number.isFinite(agentStatus.contextWindow) && agentStatus.contextWindow > 0
          ? agentStatus.contextWindow
          : (catalogCurrentContextWindow ?? agentStatus.contextWindow);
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
        await (async (): Promise<number | undefined> => {
          if (targetProviderId === undefined) return getModelById(newModelId, remoteDeviceId)?.contextWindow;
          if (!targetRouteProviderId || !targetAgentKind) return undefined;
          if (remoteDeviceId || remoteHostId) {
            return resolveProviderModelContextWindow({
              providers,
              providerId: targetRouteProviderId,
              modelId: newModelId,
              agentKind: targetAgentKind,
              effectiveWindow: false,
            });
          }
          if (effectiveAgentDeviceId) {
            const offeredProviders = providers
              .filter((provider) => provider.remoteInvocationEnabled === true)
              .map(remoteInvocationModels);
            const selectedProviderId = targetProviderId ?? effectiveSourceIdForModel(
              offeredProviders,
              null,
              newModelId,
              targetAgentKind,
            );
            const selectedProvider = selectedProviderId
              ? offeredProviders.find((provider) => provider.id === selectedProviderId)
              : undefined;
            const shareDeviceId = isProviderShareAgentDeviceId(effectiveAgentDeviceId)
              ? effectiveAgentDeviceId
              : null;
            if (!selectedProvider || (shareDeviceId && readProviderShareGroupSize(selectedProvider) !== null)) {
              return undefined;
            }
            let workingBudget: number | null = null;
            if (shareDeviceId) {
              if (typeof window === 'undefined') return undefined;
              let bounds: { budget?: unknown } | null | undefined;
              try {
                bounds = await window.electronAPI?.maker?.getSessionContextWindowBounds?.(sessionId, {
                  agent: targetAgentKind,
                  providerId: selectedProvider.id,
                  model: newModelId,
                });
              } catch (boundsError) {
                if (typeof log !== 'undefined') {
                  log.warn('model switch context window bounds lookup failed:', boundsError);
                }
                return undefined;
              }
              if (!bounds || typeof bounds !== 'object') return undefined;
              if (bounds.budget !== null) {
                const normalizedBudget = normalizeContextWindowBudget(bounds.budget);
                if (normalizedBudget === null) return undefined;
                workingBudget = normalizedBudget;
              } else {
                let limitView: { limit?: unknown } | null | undefined;
                try {
                  limitView = await window.electronAPI?.maker?.getModelContextLimit?.({
                    agent: targetAgentKind,
                    providerId: selectedProvider.id,
                    modelId: newModelId,
                    agentDeviceId: shareDeviceId,
                  });
                } catch (limitError) {
                  if (typeof log !== 'undefined') {
                    log.warn('model switch share context limit lookup failed:', limitError);
                  }
                  return undefined;
                }
                if (!limitView || typeof limitView !== 'object') return undefined;
                if (limitView.limit !== null) {
                  const normalizedLimit = normalizeContextWindowBudget(limitView.limit);
                  if (normalizedLimit === null) return undefined;
                  workingBudget = normalizedLimit;
                }
              }
            }
            return resolveRemoteContextWindow({
              catalog: { providers: offeredProviders },
              agent: targetAgentKind,
              providerId: selectedProvider.id,
              modelId: newModelId,
              workingBudget,
              isProviderShare: Boolean(shareDeviceId),
            }) ?? undefined;
          }
          if (targetAgentKind === 'pi') {
            return resolveProviderModelContextWindow({
              providers,
              providerId: targetRouteProviderId,
              modelId: newModelId,
              agentKind: targetAgentKind,
            });
          }
          if (typeof window === 'undefined') return undefined;
          try {
            const bounds = await window.electronAPI?.maker?.getSessionContextWindowBounds?.(sessionId, {
              agent: targetAgentKind,
              providerId: targetRouteProviderId,
              model: newModelId,
            });
            if (!bounds) return undefined;
            const validBudget =
              bounds.budget === null ||
              (typeof bounds.budget === 'number' && Number.isFinite(bounds.budget) && bounds.budget > 0);
            const validModelLimit =
              bounds.modelLimit === null ||
              (typeof bounds.modelLimit === 'number' && Number.isFinite(bounds.modelLimit) && bounds.modelLimit > 0);
            if (!validBudget || !validModelLimit) return undefined;
            return resolveProviderModelContextWindow({
              providers,
              providerId: targetRouteProviderId,
              modelId: newModelId,
              agentKind: targetAgentKind,
              sessionBudget: bounds.budget,
              modelLimit: bounds.modelLimit,
            });
          } catch (boundsError) {
            if (typeof log !== 'undefined') {
              log.warn('model switch context window bounds lookup failed:', boundsError);
            }
            return undefined;
          }
        })();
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
      const showUnverifiedWindowReason = () => {
        toast.error(
          t(
            !hasVerifiedTargetWindow
              ? 'ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'
              : !hasVerifiedWindows
                ? 'ipcError.MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'
                : 'ipcError.MODEL_CONTEXT_USAGE_UNKNOWN',
          ),
          { duration: 5000 },
        );
      };
      if (requireDestructiveConfirmation && (!hasVerifiedTargetWindow || !hasVerifiedUsage)) {
        showUnverifiedWindowReason();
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
      if (remoteHostId && agentStatus.isRunning) {
        toast.error(t('ipcError.MODEL_SWITCH_TASK_RUNNING'), { duration: 5000 });
        return false;
      }
      if (
        !requireDestructiveConfirmation &&
        hasVerifiedWindows &&
        targetContextWindow >= currentContextWindow
      ) {
        return acceptedWindow;
      }
      if (remoteHostId && (!hasVerifiedWindows || !hasVerifiedUsage)) {
        showUnverifiedWindowReason();
        return false;
      }
      if (!requireDestructiveConfirmation && (!trustedContextTokens || trustedContextTokens <= 0)) {
        return acceptedWindow;
      }
      const contextTokensForAssessment = trustedContextTokens ?? 0;
      const verdict = assessModelSwitchContext({
        contextTokens: contextTokensForAssessment,
        targetContextWindow,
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
      toast.warning(t('newChat.chatInput.modelSwitchContextGuard.condensedToast'), { duration: 4000 });
      return targetContextWindow ?? true;
    },
    [
      sessionId,
      remoteHostId,
      t,
      providers,
      activeModel,
      effectiveSourceId,
      currentModelAgentKind,
      runtimeAgentKind,
      deviceLinkDeviceId,
      effectiveAgentDeviceId,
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

  const sameEngineReselectRef = useRef<{
    byProvider: (
      providerId: string,
      modelId: string,
      expectedRevision?: number,
      effort?: Effort,
      fastMode?: boolean | 'ultrafast',
      onSelectionApplied?: () => void,
    ) => void | boolean | Promise<void | boolean>;
    byModel: (
      modelId: string,
      expectedRevision?: number,
      onSelectionApplied?: () => void,
    ) => void | boolean | Promise<void | boolean>;
  }>({ byProvider: () => {}, byModel: () => {} });
  const performAgentSwitch = useCallback(
    async (
      targetAgentKind: 'claude-code' | 'codex' | 'pi',
      newModelId: string,
      providerId: string | null = null,
      overrides?: {
        effort?: Effort;
        fastMode?: boolean | 'ultrafast';
        axesOnly?: boolean;
        agentDeviceId?: string | null;
        thinking?: boolean;
        onSwitchStaged?: (revision: number) => void;
        onSelectionApplied?: () => void;
      },
    ): Promise<boolean> => {
      if (!sessionId || settingsLocked) return false;
      if (hasPendingAgentSendDispatch(sessionId)) return false;
      const sourceSessionId = sessionId;
      const writeSeq = nextAgentSwitchWriteSeq(sourceSessionId);
      const intentRevAtSend = makerChatStore.getAgentSwitchIntentRev(sourceSessionId);
      const finishAgentSwitchOperation = beginAgentSwitchOperation(sourceSessionId);
      const exclusiveTurn = reserveAgentSwitchExclusive(sourceSessionId);
      try {
        await exclusiveTurn.ready;
        let confirmedContextWindow: number | undefined;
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
        const fromOtherCatalog =
          overrides?.agentDeviceId !== undefined &&
          overrides.agentDeviceId !== effectiveAgentDeviceId;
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
        const wantsFastMode = overrides?.fastMode ?? (
          providerId && modelMemory
            ? modelMemory.getFast(targetAgentKind, providerId, newModelId) ?? false
            : false
        );
        const existingTargetCaps =
          (targetAgentKind === 'codex'
            ? codexCaps.capabilities
            : targetAgentKind === 'pi'
              ? piCaps.capabilities
              : ccCaps.capabilities) ??
          getCachedCapabilities?.(targetAgentKind, catalogDeviceId) ??
          null;
        if (!existingTargetCaps && wantsFastMode && !fromOtherCatalog && catalogDeviceId) {
          await prefetchDeviceCapabilities?.(catalogDeviceId, [targetAgentKind]);
          if (
            !isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current) ||
            writeSeq !== getAgentSwitchWriteSeq(sourceSessionId)
          ) {
            return false;
          }
        }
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
            (targetAgentKind === 'codex'
              ? codexCaps.capabilities
              : targetAgentKind === 'pi'
                ? piCaps.capabilities
                : ccCaps.capabilities) ??
            getCachedCapabilities?.(targetAgentKind, catalogDeviceId) ??
            null,
          providerId,
          modelId: newModelId,
          agentKind: targetAgentKind,
          fastMode: requestedFast,
        });
        const targetFast = fromOtherCatalog
          ? overrides?.fastMode ?? false
          : fastCapable ? requestedFast : false;
        const targetThinking =
          overrides?.thinking !== undefined
            ? overrides.thinking
            : providerId && modelMemory
              ? (modelMemory.getThinking?.(targetAgentKind, providerId, newModelId) ?? true)
              : undefined;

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
        if (!isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current)) return false;
        const registeredIntent = makerChatStore.getAgentSwitchIntent(sourceSessionId);
        const registeredIntentRev = makerChatStore.getAgentSwitchIntentRev(sourceSessionId);
        const registeredIntentMatchesCurrent =
          registeredIntent !== null &&
          registeredIntent.target === targetAgentKind &&
          registeredIntent.model === newModelId &&
          (providerId === null || registeredIntent.providerId === providerId) &&
          (registeredIntent.agentDeviceId === relocateTo ||
            (registeredIntentRev !== intentRevAtSend &&
              registeredIntent.agentDeviceId === null && relocateTo === undefined &&
              agentDeviceId === null && !deviceLinkDeviceId && !remoteHostId));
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
            intentRevNow: registeredIntentRev,
          },
        });
        if (ackAction === 'discard') return false;
        if (ackAction === 'apply-intent') {
          if (result.pendingSwitchRevision !== undefined) overrides?.onSwitchStaged?.(result.pendingSwitchRevision);
          if (!registeredIntentMatchesCurrent) {
            makerChatStore.noteAgentSwitchIntent(sourceSessionId, targetAgentKind, {
              model: newModelId,
              providerId,
              effort: newEffort,
              fastMode: targetFast,
              ...(relocateTo !== undefined ? { agentDeviceId: relocateTo } : {}),
            });
          }
          const authoritative = registeredIntentMatchesCurrent ? registeredIntent : null;
          const syncedEffort = authoritative ? authoritative.effort : newEffort;
          const syncedFast = authoritative ? authoritative.fastMode : targetFast;
          const syncedProviderId = authoritative ? authoritative.providerId : providerId;
          const syncedPatch = {
            ...(syncedEffort ? { effort: syncedEffort } : {}),
            ...(syncedFast !== undefined ? { fast: syncedFast } : {}),
          };
          if (relocateTo !== undefined) {
            rememberCatalogModelPrefs(
              relocateTo,
              targetAgentKind,
              syncedProviderId,
              newModelId,
              syncedPatch,
              taskComputerModelMemory,
            );
            syncRelocatedModelPrefs(relocateTo, targetAgentKind, syncedProviderId, newModelId, syncedPatch);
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
          return isAgentSwitchEchoConfigConsistent({
            authoritative,
            requestedEffort: newEffort,
            requestedFastMode: targetFast,
          });
        }
        if (ackAction === 'same-engine-reselect') {
          const applied = providerId
            ? await sameEngineReselectRef.current.byProvider(
                providerId,
                newModelId,
                result.sameEngineRevision,
                newEffort,
                targetFast,
                overrides?.onSelectionApplied,
              )
            : await sameEngineReselectRef.current.byModel(
                newModelId,
                result.sameEngineRevision,
                overrides?.onSelectionApplied,
              );
          if (applied === false) return false;
          makerChatStore.clearAgentSwitchIntent(sourceSessionId);
          return true;
        }
        makerChatStore.noteAgentSwitched(sourceSessionId, targetAgentKind);
        if (relocateTo !== undefined) {
          rememberCatalogModelPrefs(relocateTo, targetAgentKind, providerId, newModelId, {
            effort: newEffort,
            fast: targetFast,
          }, taskComputerModelMemory);
          syncRelocatedModelPrefs(relocateTo, targetAgentKind, providerId, newModelId, {
            effort: newEffort,
            fast: targetFast,
          });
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
        overrides?.onSelectionApplied?.();
        return true;
      } catch (err) {
        toast.error(
          modelSwitchErrorText(err, t, 'newChat.chatInput.agentSwitch.failed'),
        );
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
      remoteHostId,
      agentLocationAware,
      agentDeviceId,
      effectiveAgentDeviceId,
      remoteProviders.providers,
      providers,
      ccCaps.capabilities,
      codexCaps.capabilities,
      piCaps.capabilities,
      syncRelocatedModelPrefs,
      syncSessionDraftModelPrefs,
    ],
  );
  const performAgentSwitchRef = useRef(performAgentSwitch);
  performAgentSwitchRef.current = performAgentSwitch;

  const performCrossEngineSelect = useCallback(
    async (
      {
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
      },
      onSwitchStaged?: (revision: number) => void,
      onSelectionApplied?: () => void,
    ): Promise<boolean> => {
      const overrides = effort || fast !== undefined || onSwitchStaged || onSelectionApplied
        ? {
            ...(effort ? { effort } : {}),
            ...(fast !== undefined ? { fastMode: fast } : {}),
            ...(onSwitchStaged ? { onSwitchStaged } : {}),
            ...(onSelectionApplied ? { onSelectionApplied } : {}),
          }
        : undefined;
      const applied = await performAgentSwitchRef.current(
        targetAgent,
        modelId,
        providerId,
        overrides,
      );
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
    [setSessionFavoriteAnchor],
  );

  const intentTargetAgent = agentSwitchIntent?.target ?? null;
  const sessionEngineFilter = useMemo(() => {
    if (!unifiedModelPanelEnabled) return undefined;
    if (!sessionId || !vendorKey || remoteHostId || !sessionAgentSwitchSupported) return undefined;
    const currentAgent = runtimeAgentKind ?? vendorKeyToAgentKind(vendorKey);
    if (!currentAgent) return undefined;
    return {
      currentAgent,
      runtimeAgent: runtimeAgentKind ?? undefined,
      ...(intentTargetAgent && intentTargetAgent !== currentAgent
        ? { pendingTarget: intentTargetAgent }
        : {}),
      onCrossEngineSelect: (args: Parameters<typeof performCrossEngineSelect>[0]) =>
        performCrossEngineSelect(args),
    };
  }, [
    unifiedModelPanelEnabled,
    sessionId,
    vendorKey,
    intentTargetAgent,
    remoteHostId,
    runtimeAgentKind,
    sessionAgentSwitchSupported,
    performCrossEngineSelect,
  ]);

  const sessionRemoteAgentOptions = useMemo<RemoteAgentSelectorOptions | undefined>(() => {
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
      currentAgentDeviceId: effectiveAgentDeviceId,
      ...(deviceLinkDeviceId ? { homeDeviceId: deviceLinkDeviceId } : {}),
      ...(deviceLinkDeviceId && deviceLinkDeviceName ? { homeDeviceName: deviceLinkDeviceName } : {}),
      selfDeviceId: selfDeviceId ?? null,
      ...(taskComputerModelMemory ? { localModelMemory: taskComputerModelMemory } : {}),
      deviceModelMemory: agentDeviceModelMemoryAccessors,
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

  const composerAgentIdentity = resolveModelSelectorAgentIdentity(
    runtimeAgentKind ? composerSelection.current.agentKind : runtimeAgentKind,
    composerSelection.pending ? composerSelection.display.agentKind : null,
  );
  const composerEngineMarkVendor = sessionId
    ? (composerAgentIdentity?.vendorKey ?? null)
    : (vendorKey ?? null);

  const effectiveSelectedFavoriteUid = sessionId
    ? (sessionFavoriteAnchor?.uid ?? null)
    : selectedFavoriteUid;

  const sessionEngineConfirmed = !sessionId || runtimeAgentKind != null;
  const inSessionEngineLocked = Boolean(sessionId) && !sessionEngineFilter;
  const lockedSessionAgentKind =
    inSessionEngineLocked && sessionEngineConfirmed ? (runtimeAgentKind ?? agentKind) : null;
  const unifiedPanelCapable =
    unifiedModelPanelEnabled && (!inSessionEngineLocked || lockedSessionAgentKind !== null);
  const unifiedPanelActive = unifiedPanelCapable;
  const effectiveUnifiedAgents = useMemo<readonly AgentKind[] | undefined>(
    () => (lockedSessionAgentKind ? [lockedSessionAgentKind] : unifiedAgents),
    [lockedSessionAgentKind, unifiedAgents],
  );

  const handleUnifiedDraftSelect = useCallback(
    (selection: {
      providerId: string;
      modelId: string;
      effort?: Effort;
      engine: 'cc' | 'codex' | 'pi';
      fast: boolean | 'ultrafast';
      favoriteUid: string | null;
      rowModelId?: string;
      fromRecent?: true;
      resetToRecommended?: true;
      agentDevice?: UnifiedSelectionAgentDevice;
    }) => {
      if (sessionId || settingsLocked) return;
      const targetKind = vendorKeyToAgentKind(selection.engine);
      const crossDevice =
        selection.agentDevice !== undefined &&
        (selection.agentDevice?.deviceId ?? null) !== agentDeviceId;
      const targetMemory = !crossDevice
        ? modelMemory
        : selection.agentDevice
          ? agentDeviceModelMemoryAccessors(selection.agentDevice.deviceId)
          : taskComputerModelMemory;
      const localRecent = selection.fromRecent && !crossDevice && !agentDeviceId && !deviceLinkDeviceId && !remoteHostId;
      if (targetKind && selection.providerId && !selection.resetToRecommended && !localRecent) {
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
      setSelectedProviderId(selection.providerId);
      onUnifiedDraftSelect?.({
        vendor: selection.engine,
        providerId: selection.providerId,
        modelId: selection.modelId,
        ...(selection.effort ? { effort: selection.effort } : {}),
        fast: selection.fast,
        favoriteUid: selection.favoriteUid,
        ...(localRecent ? { fromRecent: true as const } : {}),
        ...(selection.resetToRecommended ? { resetToRecommended: true as const } : {}),
        ...(selection.agentDevice !== undefined ? { agentDevice: selection.agentDevice } : {}),
      });
    },
    [sessionId, settingsLocked, modelMemory, taskComputerModelMemory, onUnifiedDraftSelect, agentDeviceId, deviceLinkDeviceId, remoteHostId],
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
      toast.error(modelSwitchErrorText(error, t, 'newChat.chatInput.switchFailed'));
    },
    [currentModelAgentKind, navigate, providers, t],
  );

  const performModelChange = useCallback(
    async (
      newModelId: string,
      expectedAgentSwitchRevision?: number,
      onSwitchStaged?: (revision: number) => void,
      onSelectionApplied?: () => void,
    ) => {
      if (settingsLocked) return false;
      if (sessionId && sessionAgentSwitchSupported && !remoteHostId && runtimeAgentKind &&
          expectedAgentSwitchRevision === undefined) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId));
        return onSwitchStaged || onSelectionApplied
          ? performAgentSwitch(intent?.target ?? runtimeAgentKind, newModelId,
            intent ? intent.providerId : effectiveSourceId ?? null, {
              ...(onSwitchStaged ? { onSwitchStaged } : {}),
              ...(onSelectionApplied ? { onSelectionApplied } : {}),
            })
          : performAgentSwitch(intent?.target ?? runtimeAgentKind, newModelId,
            intent ? intent.providerId : effectiveSourceId ?? null);
      }
      const sourceSessionId = sessionId;
      const sourceRemoteDeviceId = sourceSessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sourceSessionId))
        : undefined;
      const sourceIsRemoteSession = Boolean(sourceRemoteDeviceId);
      const isSourceSessionCurrent = () =>
        isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current);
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
      if (
        sessionId &&
        expectedAgentSwitchRevision === undefined &&
        builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))
      ) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))!;
        return await performAgentSwitch(intent.target, newModelId, null, {
          ...(intent.effort ? { effort: intent.effort as Effort } : {}),
          ...(onSwitchStaged ? { onSwitchStaged } : {}),
          ...(onSelectionApplied ? { onSelectionApplied } : {}),
        });
      }
      let rollbackModelAfterPersistFailure: { model: string; seq: number } | null = null;
      const committedActiveEffort =
        sessionId && !sourceRemoteDeviceId
          ? (effortChangeCoordinatorRef.current.getCommittedEffort(sessionId) ?? activeEffort)
          : activeEffort;
      if (activeModel && activeModel !== newModelId) {
        setRememberedEffort(activeModel, committedActiveEffort);
      }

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
      const nextThinking = resolveModelThinkingIntent({
        kind: currentModelAgentKind,
        providerId: effectiveSourceId,
        modelId: newModelId,
        memory: modelMemory,
        deviceLinkDeviceId,
      });
      try {
        if (sessionId) {
          if (sourceRemoteDeviceId) {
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
                  modelSwitchErrorText(err, t, 'newChat.chatInput.remoteSwitchFailed'),
                );
              }
              return false;
            } finally {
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
            if (!remoteDeferred) onSelectionApplied?.();
          } else {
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
            if (!deferredUntilTurnEnd && modelFastSupported(newModelId, effectiveSourceId)) {
              makerChatStore.mirrorSessionFields(sessionId, { fastMode: restoredFast });
            }
            if (!deferredUntilTurnEnd) onSelectionApplied?.();
          }
          onModelDidChange?.(newModelId);
          onEffortDidChange?.(newEffort, sessionId, sourceRemoteDeviceId);
          rememberProviderChoice(newModelId, newEffort);
          return;
        }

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
    (
      newModelId: string,
      expectedAgentSwitchRevision?: number,
      onSwitchStaged?: (revision: number) => void,
      onSelectionApplied?: () => void,
    ): Promise<void | boolean> => {
      const remoteDeviceId = sessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sessionId))
        : undefined;
      const select = () => performModelChange(newModelId, expectedAgentSwitchRevision, onSwitchStaged, onSelectionApplied);
      if (!sessionId) return select();
      if (!remoteDeviceId) return effortChangeCoordinatorRef.current.enqueue(sessionId, select);
      if (sessionAgentSwitchSupported && !remoteHostId && runtimeAgentKind && expectedAgentSwitchRevision === undefined) {
        return select();
      }
      return runRemoteModelSelection(sessionId, select);
    },
    [deviceLinkDeviceId, performModelChange, sessionId, sessionAgentSwitchSupported, remoteHostId, runtimeAgentKind],
  );

  const handleEffortChange = useCallback(
    async (newEffort: Effort, options?: EffortChangeOptions): Promise<boolean> => {
      if (settingsLocked) return false;
      const intent = sessionId ? builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId)) : null;
      if (intent && (intent.target === 'pi' || intent.target !== runtimeAgentKind ||
          (intent.agentDeviceId !== undefined && intent.agentDeviceId !== agentDeviceId))) {
        return (
          (await performAgentSwitch(intent.target, intent.model, intent.providerId, {
            effort: newEffort,
            fastMode: intent.fastMode,
            axesOnly: true,
          })) !== false
        );
      }
      const isPendingManagedRoute = modelGroups?.managedMeta?.pendingSwitch === true;
      const persistGlobalModelEffort = !(modelGroups?.managedMeta && (!modelGroups.managedMeta.isSourceRoute || isPendingManagedRoute));
      if (activeModel && persistGlobalModelEffort) {
        setRememberedEffort(activeModel, newEffort);
      }
      try {
        if (sessionId) {
          const remoteDeviceId = deviceLinkDeviceId ?? getSessionDeviceId(sessionId);
          if (remoteDeviceId) {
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
                if (optimisticSwitch) {
                  setPendingRemoteSwitch((current) => (current === optimisticSwitch ? null : current));
                }
                toast.error(
                  modelSwitchErrorText(err, t, 'newChat.chatInput.remoteSwitchFailed'),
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
            await enqueueEffortChange(effortChangeCoordinatorRef.current, sessionId, newEffort, {
              persist: (targetSessionId, effort) =>
                window.electronAPI.maker.setEffort(targetSessionId, effort, { taskChoice: true }),
              onCommitted: (targetSessionId, effort) => {
                if (activeModel && persistGlobalModelEffort)
                  syncSessionDraftModelPrefs(activeModel, { effort, fast: fastMode });
                if (!isPendingManagedRoute) onEffortDidChange?.(effort, targetSessionId);
                if (activeModel && persistGlobalModelEffort) rememberProviderChoice(activeModel, effort);
              },
            });
            return true;
          }
          if (!isPendingManagedRoute) onEffortDidChange?.(newEffort, sessionId, remoteDeviceId);
          if (activeModel && persistGlobalModelEffort) rememberProviderChoice(activeModel, newEffort);
          return true;
        }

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
      runtimeAgentKind,
      agentDeviceId,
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
      onSwitchStaged?: (revision: number) => void,
      onSelectionApplied?: () => void,
    ) => {
      if (settingsLocked) return false;
      if (sessionId && sessionAgentSwitchSupported && !remoteHostId && runtimeAgentKind &&
          expectedAgentSwitchRevision === undefined) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId));
        return performAgentSwitch(intent?.target ?? runtimeAgentKind,
          reconciledModelId ?? intent?.model ?? activeModel, newProviderId, {
            effort: reconciledEffort,
            fastMode: reconciledFast,
            ...(onSwitchStaged ? { onSwitchStaged } : {}),
            ...(onSelectionApplied ? { onSelectionApplied } : {}),
          });
      }
      const sourceSessionId = sessionId;
      const sourceRemoteDeviceId = sourceSessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sourceSessionId))
        : undefined;
      const sourceIsRemoteSession = Boolean(sourceRemoteDeviceId);
      const isSourceSessionCurrent = () =>
        isSessionScopeCurrent(sourceSessionId, currentSessionIdRef.current);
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
      if (
        sessionId &&
        expectedAgentSwitchRevision === undefined &&
        builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))
      ) {
        const intent = builtinAgentSwitchIntent(makerChatStore.getAgentSwitchIntent(sessionId))!;
        const nextEffort = resolveIntentReselectEffort(reconciledEffort, intent.effort);
        return await performAgentSwitch(
          intent.target,
          reconciledModelId ?? intent.model,
          newProviderId,
          {
            ...(nextEffort ? { effort: nextEffort as Effort } : {}),
            ...(reconciledFast !== undefined ? { fastMode: reconciledFast } : {}),
            ...(onSwitchStaged ? { onSwitchStaged } : {}),
            ...(onSelectionApplied ? { onSelectionApplied } : {}),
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
        applyProviderSelection();
      }
      if (sessionId && sourceRemoteDeviceId) {
        const targetModel =
          reconciledModelId && reconciledModelId !== activeModel ? reconciledModelId : activeModel;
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
        setPendingRemoteSwitch({
          model: targetModel,
          effort: targetEffort,
          providerId: newProviderId,
          fastMode: restoredFast,
          directModelPick: true,
        });
        setRemoteSwitchInFlight(true);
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
              modelSwitchErrorText(err, t, 'newChat.chatInput.remoteSwitchFailed'),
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
        if (!remoteDeferred) onSelectionApplied?.();
        return;
      }

      const kind = currentModelAgentKind;
      const remember = (modelId: string, eff: Effort) => {
        if (kind && newProviderId && modelId)
          modelMemory?.setEffort(kind, newProviderId, modelId, eff);
      };
      const applyModelAndEffort = async (modelId: string, eff: Effort) => {
        if (sessionId) {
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
                    ...(newProviderId === 'openai' ? { taskChoice: true as const } : {}),
                    ...(targetThinking !== undefined ? { thinking: targetThinking } : {}),
                    ...(confirmedContextWindow ? { confirmedContextWindow } : {}),
                  } as {
                    effort: string | null;
                    fastMode: boolean | 'ultrafast';
                    thinking?: boolean;
                    confirmedContextWindow?: number;
                    taskChoice?: true;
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
          if (!deferredUntilTurnEnd && modelFastSupported(modelId, newProviderId)) {
            makerChatStore.mirrorSessionFields(sessionId, { fastMode: restoredFast });
          }
          if (!deferredUntilTurnEnd) onSelectionApplied?.();
        }
        onModelDidChange?.(modelId);
        onEffortDidChange?.(eff, sessionId);
        remember(modelId, eff);
        return true;
      };
      try {
        if (reconciledModelId && reconciledModelId !== activeModel) {
          return await applyModelAndEffort(
            reconciledModelId,
            resolveSwitchEffort(reconciledModelId, newProviderId, reconciledEffort),
          );
        }
        const { efforts, defaultEffort } = resolveModelEfforts(activeModel, newProviderId);
        const providerEffort =
          modelMemory && currentModelAgentKind && newProviderId
            ? modelMemory.getEffort(currentModelAgentKind, newProviderId, activeModel)
            : undefined;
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
      onSwitchStaged?: (revision: number) => void,
      onSelectionApplied?: () => void,
    ): Promise<void | boolean> => {
      const remoteDeviceId = sessionId
        ? (deviceLinkDeviceId ?? getSessionDeviceId(sessionId))
        : undefined;
      const select = () => performProviderChange(
        newProviderId,
        reconciledModelId,
        reconciledEffort,
        expectedAgentSwitchRevision,
        reconciledFast,
        onSwitchStaged,
        onSelectionApplied,
      );
      if (!sessionId) return select();
      if (!remoteDeviceId) return effortChangeCoordinatorRef.current.enqueue(sessionId, select);
      if (sessionAgentSwitchSupported && !remoteHostId && runtimeAgentKind && expectedAgentSwitchRevision === undefined) {
        return select();
      }
      return runRemoteModelSelection(sessionId, select);
    },
    [deviceLinkDeviceId, performProviderChange, sessionId, sessionAgentSwitchSupported, remoteHostId, runtimeAgentKind],
  );

  sameEngineReselectRef.current = {
    byProvider: (providerId, modelId, expectedRevision, effort, fastMode, onSelectionApplied) =>
      performProviderChange(
        providerId,
        modelId,
        effort,
        expectedRevision,
        fastMode,
        undefined,
        onSelectionApplied,
      ),
    byModel: (modelId, expectedRevision, onSelectionApplied) =>
      performModelChange(modelId, expectedRevision, undefined, onSelectionApplied),
  };

  useEffect(() => {
    if (!sessionModelPickRef || !sessionId) return;
    const pick: SessionModelPick = async ({ agent, providerId, modelId, effort, fastMode: targetFastMode, agentDeviceId: targetAgentDeviceId }) => {
      const targetLocation = targetAgentDeviceId === undefined ? effectiveAgentDeviceId : targetAgentDeviceId;
      const crossLocation = targetLocation !== effectiveAgentDeviceId;
      if (crossLocation || providerId === null) {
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
  const handleManageDeviceProviders = useCallback((targetDeviceId: string, target?: ProvidersNavigationTarget) => {
    openRemoteDeviceSettings(navigate, targetDeviceId, 'providers', target);
  }, [navigate]);

  const handleReconnectSource = useCallback(() => {
    const params = new URLSearchParams({ tab: 'providers' });
    if (activeProviderId) params.set('connect', activeProviderId);
    if (activeModel) params.set('model', activeModel);
    if (currentModelAgentKind) params.set('agent', currentModelAgentKind);
    navigate(`/settings?${params.toString()}`);
  }, [navigate, activeProviderId, activeModel, currentModelAgentKind]);

  const handlePermissionModeChange = useCallback(
    async (newMode: PermissionMode, options?: { confirmFullAccess?: boolean }): Promise<boolean> => {
      if (settingsLocked || localAppToolPolicy) return false;
      const previousMode = activePermissionModeRef.current;
      if (options?.confirmFullAccess && requiresFullAccessConfirmation(previousMode, newMode)) {
        const confirmed = await confirmDialog({
          title: t('newChat.chatInput.fullAccessConfirmation.title'),
          description: t('newChat.chatInput.fullAccessConfirmation.description'),
          content: <FullAccessConfirmContent />,
          describeContent: true,
          maxWidth: 440,
          confirmText: t('newChat.chatInput.fullAccessConfirmation.confirm'),
          cancelText: t('newChat.chatInput.fullAccessConfirmation.cancel'),
          confirmIcon: <TriangleAlert size={14} />,
        });
        if (!confirmed) return false;
      }
      try {
        if (sessionId) {
          if (getSessionDeviceId(sessionId)) {
            await makerApiFor(sessionId).setPermissionMode(sessionId, newMode);
          } else {
            await window.electronAPI.maker.setPermissionMode(sessionId, newMode);
          }
        }
        onPermissionModeDidChange?.(newMode);
        return true;
      } catch (err) {
        log.warn('permission change failed:', err);
        toast.error(t('newChat.chatInput.permissionSwitchFailed'));
        return false;
      }
    },
    [sessionId, onPermissionModeDidChange, t, confirmDialog, settingsLocked, localAppToolPolicy],
  );
  const handlePermissionSelectorChange = useCallback(
    (newMode: PermissionMode) => {
      permissionFeedbackActiveRef.current.seq += 1;
      return handlePermissionModeChange(newMode);
    },
    [handlePermissionModeChange],
  );
  useEffect(() => {
    handlePermissionModeChangeRef.current = handlePermissionModeChange;
  }, [handlePermissionModeChange]);
  const permissionLabelNamespace = pluginEnginePermissionModes
    ? 'acp'
    : (vendorKeyToAgentKind(vendorKey) ?? 'claude-code');
  const notifyPermissionShortcutSwitch = useCallback(
    (mode: PermissionMode, optionsAtTrigger: readonly PermissionModeDescriptor[]) => {
      const options =
        permissionCycleOptionsRef.current.length > 0
          ? permissionCycleOptionsRef.current
          : optionsAtTrigger;
      const modeLabel = getPermissionModeLabel(
        t,
        mode,
        options,
        permissionLabelNamespace,
      );
      const feedbackMessage = t('newChat.chatInput.permissionSwitched', { mode: modeLabel });
      const existingToastId = activePermissionShortcutToastId;
      const existingActive = existingToastId
        ? getToastSnapshot().find((item) => item.id === existingToastId)
        : undefined;
      if (existingToastId && !existingActive?.exiting) {
        toast.update(existingToastId, feedbackMessage, { duration: 2000 });
      } else {
        let createdId = '';
        createdId = toast.info(feedbackMessage, {
          duration: 2000,
          onClose: () => {
            if (activePermissionShortcutToastId === createdId) {
              activePermissionShortcutToastId = null;
            }
          },
        });
        activePermissionShortcutToastId = createdId;
      }
      setPermissionShortcutHighlightSeq((count) => count + 1);
    },
    [t, permissionLabelNamespace],
  );
  useEffect(() => {
    notifyPermissionShortcutSwitchRef.current = notifyPermissionShortcutSwitch;
  }, [notifyPermissionShortcutSwitch]);

  const handleFolderSelect = useCallback(
    async (folderPath: string) => {
      addRecentFolder(folderPath);
      try {
        if (sessionId) {
          await sessionService.update(sessionId, { workingDir: folderPath });
        }
        turnGenRef.current += 1;
        showRecommendationRef.current = false;
        if (sessionId) dismissPromptRecommendation(sessionId);
        setWorkingDir(folderPath);
        onWorkingDirChange?.(folderPath);
      } catch {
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
      const result = await predictPromptUntilDisabled(makerApiForSticky(sessionId), {
        sessionId,
        agentKind: predictionAgentKind,
        messages: (messages ?? []).slice(-20).map(({ role, content }) => ({ role, content })),
        workingDir: workingDirRef.current ?? undefined,
        turnGen: turnGenRef.current,
        completionRevision: revision,
      }, isCurrent);
      return result?.prompt ?? null;
    },
  });
  const showRecommendationOverlay = shouldShowComposerPromptRecommendation({
    ...recommendationComposerState,
    prompt: recommendedPrompt,
  });
  showRecommendationRef.current = showRecommendationOverlay;
  const [dismissedPreviewPrompt, setDismissedPreviewPrompt] = useState<string | null>(null);
  if (!previewPrompt && dismissedPreviewPrompt !== null) setDismissedPreviewPrompt(null);
  const showPromptPreview =
    !!previewPrompt && previewPrompt !== dismissedPreviewPrompt && !composerMutationLocked;
  const voiceHintEmpty =
    !!editor && !editor.isDestroyed && composerDocIsEmpty(editor.state.doc) && !hasVoiceDraftText;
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
  const canSend = hasComposerPayload || showRecommendationOverlay;
  const makeNeedsNoModel = CINDY_MAKE_ENABLED && (noConnectedSource || selectedSourceDisconnected) && !!editor &&
    !hasPreparedOrPendingAttachments && classifyCindyMakeCommand(
      serializeEditorContent(editor).text, slashCommandsReady ? mergedCommands : null,
    ).kind === 'start';
  const [voiceReleaseToSendActive, setVoiceReleaseToSendActive] = useState(false);
  const sourceGateApplies = !makeNeedsNoModel && !canAttemptBaselineRecovery && (noConnectedSource || selectedSourceDisconnected);
  const commonSendDisabled = queueEditActive
    ? Boolean(
        disabled || sendBlocked || waitingForFolders || waitingForRemoteModels ||
          sendDispatchInFlight ||
          voiceBusyOnCurrentComposer ||
          (!hasMessage && !hasPreparedOrPendingAttachments),
      )
    : Boolean(
    disabled || sendBlocked || sessionModelLoading || waitingForFolders || waitingForRemoteModels ||
    (remoteModelListBlocked && !remoteSendWaitable) ||
    agentSwitchInFlight ||
    sendDispatchInFlight ||
    (!voiceBusyOnCurrentComposer && !canSend && !hasVoiceDraftText) ||
    (voiceBusyOnCurrentComposer &&
      (voiceInput.state === 'submitting' || voiceInput.state === 'refining')),
  );
  const modeBlocked = (mode: MessageDeliveryMode) => !queueEditActive && sourceGateApplies &&
    !(canRecoverManagedSource && mode === 'queue');
  const sendButtonDisabled = commonSendDisabled || modeBlocked(defaultDeliveryMode);
  const mainSlotIsStop =
    !queueEditActive &&
    canStop &&
    (sendDispatchInFlight || (!canSend && !voiceBusyOnCurrentComposer));
  const showSecondaryStop =
    !queueEditActive &&
    canStop &&
    (canSend || voiceBusyOnCurrentComposer) &&
    !sendDispatchInFlight;
  const mainSlotIsVoice = Boolean(
    onStartVoiceConversation &&
      !voiceConversationActive &&
      !queueEditActive &&
      !mainSlotIsStop &&
      !hasComposerPayload &&
      !hasVoiceDraftText &&
      !voiceBusyOnCurrentComposer,
  );
  const deliveryChoiceAvailable =
    deliveryChoiceContext &&
    canSteerInCurrentContext &&
    !queueEditActive &&
    !mainSlotIsStop &&
    !mainSlotIsVoice &&
    !voiceBusyOnCurrentComposer &&
    !voiceReleaseToSendActive &&
    !commonSendDisabled && (!modeBlocked(runningDeliveryMode) || !modeBlocked(alternateDeliveryMode));
  const modifierSendsAlternate = composerSendShortcutPreference === 'enter';
  composerCanSubmitRef.current = !queueEditActive && !sendButtonDisabled;
  useEffect(() => {
    if (!initialSubmit || initialSubmit.storageKey !== storageKey || !sessionId) return;
    if (initialSubmit.text.startsWith('/') || parseGhostCommandToken(initialSubmit.text)) {
      if (cancelledInitialSubmitKeyRef.current !== storageKey) {
        cancelledInitialSubmitKeyRef.current = storageKey;
        initialSubmit.take();
      }
      return;
    }
    if (!editor || editor.isDestroyed ||
        !hasHydratedRef.current || editorStorageKeyRef.current !== storageKey || !composerHydrationGeneration ||
        queueEditActive || sendButtonDisabled || remoteSendShouldWait || voiceBusyOnCurrentComposer ||
        composerMutationLockedRef.current || hasPendingAgentSendDispatch(sessionId)) return;
    const files = latestAttachmentsRef.current;
    if (files.length < initialSubmit.attachmentIds.length) return;
    if (!initialSubmit.take()) return;
    if (cancelledInitialSubmitKeyRef.current === storageKey || editor.view.composing) return;
    if (serializeEditorContent(editor).text.trim() !== initialSubmit.text || browserCommentsRef.current.length ||
        files.length !== initialSubmit.attachmentIds.length ||
        files.some((file, index) => file.id !== initialSubmit.attachmentIds[index])) return;
    const sendRun = dispatchSend('queue');
    registerPendingComposerSend(initialSubmit.storageKey, sendRun);
  }, [initialSubmit, storageKey, sessionId, editor, composerHydrationGeneration,
    queueEditActive, sendButtonDisabled, remoteSendShouldWait, voiceBusyOnCurrentComposer, attachments, dispatchSend]);
  useEffect(() => {
    voiceInputCanStopAndSendRef.current = !queueEditActive && !sendButtonDisabled;
  }, [queueEditActive, sendButtonDisabled]);
  const canReleaseVoiceToSend = Boolean(
    !disabled && (voiceInput.isListening || canSend || hasVoiceDraftText),
  );
  const folderBasename = workingDir ? workingDir.split(/[\\/]/).pop() : null;

  const showTopSlot = !!topSlot;
  const showFusedWrapper = showTopSlot;
  const isCreateAgentVariant = visualVariant === 'create-agent';
  const useNarrowToolbar = narrowToolbar || autoNarrowToolbar;
  const useCompactMiddleToolbar =
    isCreateAgentVariant && (toolbarWidthMeasured ? autoNarrowToolbar : narrowToolbar);
  const useUltraCompactToolbar =
    useNarrowToolbar && (!toolbarWidthMeasured || toolbarWidthMode === 'ultra' || toolbarWidthMode === 'tight');
  const allowToolbarWrap = toolbarWidthMode === 'tight' ||
    (useUltraCompactToolbar && voiceInput.isListening) ||
    (hasPluginToolbar && (useUltraCompactToolbar || voiceBusyOnCurrentComposer || showSecondaryStop));
  const pluginHeader = pluginUiCandidates.header && !remoteHostId && !deviceLinkDeviceId
    ? <PluginUiSlot position="composer.header" sessionId={sessionId} /> : null;

  const permissionControlsDisabled =
    runtimeControlsDisabled || sendDispatchInFlight || waitingForFolders || waitingForRemoteModels || settingsLocked || sharedGuest;
  const planModeIndicatorDisabled =
    runtimeControlsDisabled || sendDispatchInFlight || waitingForFolders || waitingForRemoteModels || voiceBusyOnCurrentComposer;

  const activeModelPickerRequestRef = useRef<{ sessionId: string | null; nonce: number } | null>(null);
  const inFlightModelPickerSelectionsRef = useRef(0);
  useEffect(() => {
    const targetSessionId = sessionId ?? null;
    if (activeModelPickerRequestRef.current?.sessionId !== targetSessionId) {
      activeModelPickerRequestRef.current = null;
    }
    if (modelPickerRequest) {
      activeModelPickerRequestRef.current = { sessionId: targetSessionId, nonce: modelPickerRequest };
    }
  }, [sessionId, modelPickerRequest]);

  const handleModelPickerIdleClose = useCallback(() => {
    const closedRequest = activeModelPickerRequestRef.current;
    const requestNonce = closedRequest?.sessionId === (sessionId ?? null)
      ? closedRequest.nonce
      : undefined;
    activeModelPickerRequestRef.current = null;
    onModelPickerIdleClose?.({
      hasPendingSelection: inFlightModelPickerSelectionsRef.current > 0,
      ...(requestNonce === undefined ? {} : { requestNonce }),
    });
  }, [onModelPickerIdleClose, sessionId]);

  const notifyModelPickerSelectionApplied = useCallback((
    requestNonce: number,
    expectedSwitchRevision?: number,
    directSelectionApplied?: boolean,
  ) => {
    if (!onModelPickerSelectionApplied) return;
    void Promise.resolve(onModelPickerSelectionApplied({
      requestNonce,
      ...(expectedSwitchRevision === undefined ? {} : { expectedSwitchRevision }),
      ...(directSelectionApplied ? { directSelectionApplied: true } : {}),
    })).catch((error) => {
      log.warn('model picker recovery failed', error);
    });
  }, [onModelPickerSelectionApplied]);

  const runModelPickerSelection = useCallback(async <T,>(
    apply: (callbacks?: {
      onSwitchStaged: (revision: number) => void;
      onSelectionApplied: () => void;
    }) => T | Promise<T>,
  ): Promise<T> => {
    const activeRequest = activeModelPickerRequestRef.current;
    const targetSessionId = sessionId ?? null;
    const requestNonce = onModelPickerSelectionApplied
      && activeRequest
      && activeRequest.sessionId === targetSessionId
      ? activeRequest.nonce
      : undefined;
    if (requestNonce === undefined) {
      return apply(undefined);
    }
    let expectedSwitchRevision: number | undefined;
    let directSelectionApplied = false;
    inFlightModelPickerSelectionsRef.current += 1;
    try {
      const applied = await apply({
        onSwitchStaged: (revision) => {
          expectedSwitchRevision = revision;
        },
        onSelectionApplied: () => {
          directSelectionApplied = true;
        },
      });
      if (applied !== false) {
        if (activeModelPickerRequestRef.current?.nonce === requestNonce) {
          activeModelPickerRequestRef.current = null;
        }
        notifyModelPickerSelectionApplied(requestNonce, expectedSwitchRevision, directSelectionApplied);
      }
      return applied;
    } finally {
      inFlightModelPickerSelectionsRef.current -= 1;
    }
  }, [notifyModelPickerSelectionApplied, onModelPickerSelectionApplied, sessionId]);

  const handleModelPickerModelChange = useCallback(
    (newModelId: string) =>
      runModelPickerSelection((callbacks) =>
        callbacks
          ? handleModelChange(newModelId, undefined, callbacks.onSwitchStaged, callbacks.onSelectionApplied)
          : handleModelChange(newModelId),
      ),
    [handleModelChange, runModelPickerSelection],
  );
  const handleModelPickerProviderChange = useCallback(
    (
      providerId: string | null,
      modelId?: string,
      effort?: Effort,
      fast?: boolean | 'ultrafast',
    ) =>
      runModelPickerSelection((callbacks) =>
        callbacks
          ? handleProviderChange(providerId, modelId, effort, undefined, fast, callbacks.onSwitchStaged, callbacks.onSelectionApplied)
          : handleProviderChange(providerId, modelId, effort, undefined, fast),
      ),
    [handleProviderChange, runModelPickerSelection],
  );
  const handleModelPickerProviderConfigure = useCallback(
    (
      providerId: string | null,
      modelId?: string,
      effort?: Effort,
      fast?: boolean | 'ultrafast',
    ) => handleProviderChange(providerId, modelId, effort, undefined, fast),
    [handleProviderChange],
  );
  const modelPickerSessionEngineFilter = useMemo(() => {
    if (!sessionEngineFilter) return undefined;
    return {
      ...sessionEngineFilter,
      onCrossEngineSelect: (args: Parameters<typeof performCrossEngineSelect>[0]) =>
        runModelPickerSelection((callbacks) => performCrossEngineSelect(args, callbacks?.onSwitchStaged, callbacks?.onSelectionApplied)),
      onCrossEngineConfigure: (args: Parameters<typeof performCrossEngineSelect>[0]) =>
        performCrossEngineSelect(args),
    };
  }, [performCrossEngineSelect, runModelPickerSelection, sessionEngineFilter]);
  const handleModelPickerAgentSwitch = useCallback<typeof performAgentSwitch>(
    (targetAgent, targetModel, targetProviderId, overrides) =>
      runModelPickerSelection((callbacks) =>
        callbacks
          ? performAgentSwitch(targetAgent, targetModel, targetProviderId, {
              ...overrides,
              onSwitchStaged: (revision) => {
                overrides?.onSwitchStaged?.(revision);
                callbacks.onSwitchStaged(revision);
              },
              onSelectionApplied: () => {
                overrides?.onSelectionApplied?.();
                callbacks.onSelectionApplied();
              },
            })
          : performAgentSwitch(targetAgent, targetModel, targetProviderId, overrides),
      ),
    [performAgentSwitch, runModelPickerSelection],
  );
  const modelPickerPluginEngines = useMemo(() => {
    if (!pluginEngines) return undefined;
    return {
      ...pluginEngines,
      onSelect: (selection: Parameters<typeof pluginEngines.onSelect>[0]) =>
        runModelPickerSelection(async (callbacks) =>
          (await (callbacks
            ? pluginEngines.onSelect(selection, callbacks)
            : pluginEngines.onSelect(selection))) !== false,
        ),
      onSelectConfigure: (selection: Parameters<typeof pluginEngines.onSelect>[0]) =>
        pluginEngines.onSelect(selection),
    };
  }, [pluginEngines, runModelPickerSelection]);
  const modelPickerPluginEngineSession = useMemo(() => {
    if (!pluginEngineSession) return undefined;
    return {
      ...pluginEngineSession,
      onSelectModel: (
        modelId: Parameters<typeof pluginEngineSession.onSelectModel>[0],
        effort?: Parameters<typeof pluginEngineSession.onSelectModel>[1],
        fastMode?: Parameters<typeof pluginEngineSession.onSelectModel>[2],
      ) =>
        runModelPickerSelection((callbacks) =>
          callbacks
            ? pluginEngineSession.onSelectModel(modelId, effort, fastMode, {
                onSelectionApplied: callbacks.onSelectionApplied,
              })
            : pluginEngineSession.onSelectModel(modelId, effort, fastMode),
        ),
      onSelectModelConfigure: (
        modelId: Parameters<typeof pluginEngineSession.onSelectModel>[0],
        effort?: Parameters<typeof pluginEngineSession.onSelectModel>[1],
        fastMode?: Parameters<typeof pluginEngineSession.onSelectModel>[2],
      ) => pluginEngineSession.onSelectModel(modelId, effort, fastMode),
    };
  }, [pluginEngineSession, runModelPickerSelection]);
  const modelSelector = !hideRuntimeControls && !sessionModelLoading && (
    <ModelSelector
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
      onPickerIdleClose={handleModelPickerIdleClose}
      sshCodex={sshCodexCatalog}
      modelId={activeModel}
      effort={activeEffort}
      onModelChange={handleModelPickerModelChange}
      onModelConfigure={handleModelChange}
      onEffortChange={handleEffortChange}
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
      agentIdentity={
        sessionId
          ? composerAgentIdentity
          : undefined
      }
      selectionPreparation={storedAgentSwitchIntent ? storedAgentSwitchIntent.preparation ?? 'pending' : undefined}
      optimisticModelSelection={remoteSwitchInFlight && pendingRemoteSwitch?.directModelPick === true}
      engineMarkVendor={unifiedPanelActive ? composerEngineMarkVendor : null}
      unifiedPanel={unifiedPanelActive}
      recordRecentUsage={!remoteHostId && deviceLinkDeviceId === null}
      {...(unifiedPanelActive
        ? {
            quickConfig: {
              device: deviceLinkDeviceId
                ? { deviceId: deviceLinkDeviceId, name: deviceLinkDeviceName }
                : null,
              onManageDeviceProviders: handleManageDeviceProviders,
            },
          }
        : {})}
      unifiedAgents={effectiveUnifiedAgents}
      sessionEngineFilter={modelPickerSessionEngineFilter}
      onUnifiedSelect={
        !sessionId && unifiedPanelActive && onUnifiedDraftSelect
          ? handleUnifiedDraftSelect
          : undefined
      }
      {...(!sessionId && unifiedPanelActive && pluginModels ? { pluginModels } : {})}
      {...(unifiedPanelActive && modelGroups ? { modelGroups } : {})}
      readModelGroupDevices={unifiedPanelActive ? readModelGroupDevices : undefined}
      {...(unifiedPanelActive && modelPickerPluginEngines && (!sessionId || sessionAgentSwitchSupported)
        ? { pluginEngines: modelPickerPluginEngines } : {})}
      {...(modelPickerPluginEngineSession && !agentSwitchIntent ? { pluginEngineSession: modelPickerPluginEngineSession } : {})}
      {...(sharedGuest && sharedRemoteModelDisplay?.modelName && !pluginEngineSession && !agentSwitchIntent
        ? {
            resolvedTriggerSource: {
              modelName: sharedRemoteModelDisplay.modelName,
              ...(sharedRemoteModelDisplay.effort ? { effort: sharedRemoteModelDisplay.effort } : {}),
              ...(sharedRemoteModelDisplay.effortDisplayName ? { effortDisplayName: sharedRemoteModelDisplay.effortDisplayName } : {}),
              ...(sharedRemoteModelDisplay.modelIcon ? { modelIcon: sharedRemoteModelDisplay.modelIcon } : {}),
              ...(sharedRemoteModelDisplay.providerLogoKind
                ? { providerLogoKind: sharedRemoteModelDisplay.providerLogoKind as import('@cindy/model-providers').ProviderView['logoKind'] }
                : {}),
            },
          }
        : {})}
      {...(pluginEnginePending ? { pluginEnginePending } : {})}
      selectedFavoriteUid={effectiveSelectedFavoriteUid}
      onSessionFavoriteAnchorChange={
        sessionId && unifiedPanelActive ? setSessionFavoriteAnchor : undefined
      }
      agentSwitch={
        !unifiedPanelActive &&
        sessionId &&
        vendorKey &&
        !remoteHostId &&
        sessionAgentSwitchSupported
          ? {
              currentVendor: vendorKey,
              onSwitch: handleModelPickerAgentSwitch,
            }
          : undefined
      }
      deviceId={catalogDeviceId}
      remoteAgent={remoteAgentOptions && unifiedPanelActive && onUnifiedDraftSelect
        ? remoteAgentOptions
        : sessionRemoteAgentOptions && unifiedPanelActive
          ? sessionRemoteAgentOptions
          : undefined}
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
      excludeSubscriptionDirect={!!remoteHostId}
      excludeChatBridgedCodex={!!remoteHostId}
      dense={effectiveDenseToolbar}
      currentProviderId={activeProviderId}
      sourceDisconnected={selectedSourceDisconnected}
      draftModelWarning={draftModelUnavailable ? draftModelStatus : null}
      silentSwitchTarget={canAttemptBaselineRecovery ? silentSwitchTarget : undefined}
      preserveDraftModel={preserveDraftModel}
      {...(taskSourceProvider ? { taskSourceProvider } : {})}
      reselectEmitsChange={followsMovedCodexAccount || selectedSourceDisconnected || draftModelUnavailable || storedAgentSwitchIntent?.preparation === 'failed' || runtimeAgentKind === 'pi'}
      actualRoute={!!sessionId}
      subscriptionTaskId={sessionId ?? undefined}
      taskStarted={taskStarted}
      onProviderChange={handleModelPickerProviderChange}
      onProviderConfigure={handleModelPickerProviderConfigure}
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
      useMorphPopover
      restoreFocusTarget={composerSuggestionFocusTarget}
    />
  );
  if (modelPickerOnly) return modelSelector || null;
  const teamDetails = draftTeam && (
    <>
      {draftTeam.membersLabel && <p className={cn('px-2 text-12 text-[var(--text-secondary)]', bottomDraft ? 'mb-2' : 'mt-2')}>{draftTeam.membersLabel}</p>}
      {draftTeam.notice && <p role="status" className={cn('px-2 text-12 text-[var(--warning-fg)]', bottomDraft ? 'mb-1' : 'mt-1')}>{draftTeam.notice}</p>}
    </>
  );

  return <PluginUiComposerActionScope sessionId={composerActionSessionId} editor={editor} disabled={composerMutationLocked}>
    <div className="relative flex w-full flex-col items-center gap-4 [&>[data-plugin-composer-header]]:-mb-2" data-chat-input-root>
      {pluginComposerSnapshot && sessionId && editor &&
        !disabled && !sharedGuest && !remoteHostId && !deviceLinkDeviceId && !queueEditActive &&
        hasHydratedRef.current && storageKeyForDraftRef.current === storageKey && isDataOwnerGenerationCurrent(editorDataOwnerRef.current) &&
        <PluginComposerSnapshot editor={editor} sessionId={sessionId} owner={editorDataOwnerRef.current}
          {...pluginComposerSnapshot} attachments={attachments}
          runtimeConfig={{
            agentKind: pluginEngineSwitchIntent?.target ?? (pluginEngineActive && !agentSwitchIntent ? 'acp' : composerSelection.display.agentKind),
            model: pluginEngineSwitchIntent?.model ?? composerSelection.display.model,
            providerId: pluginEngineSwitchIntent ? pluginEngineSwitchIntent.providerId
              : composerSelection.display.providerId
                ?? (!catalogDeviceId || catalogDeviceId === selfDeviceId ? effectiveSourceId : null),
            effort: pluginEngineSwitchIntent ? pluginEngineSwitchIntent.effort ?? null : composerSelection.display.effort,
            fastMode: pluginEngineSwitchIntent ? pluginEngineSwitchIntent.fastMode ?? false : composerSelection.display.fastMode,
            permissionMode: activePermissionMode,
          }} />}
      {pluginUiCandidates.completion.length > 0 && <PluginUiCompletionBridge
        entries={pluginUiCandidates.completion} sessionId={sessionId ?? null} onResult={setPluginCompletionResult}
        request={pluginCompletionKey && !composerMutationLocked && (paletteOpen || typedAtOpen) && trigger.kind !== 'none'
          ? { key: pluginCompletionKey, trigger: trigger.kind === 'at' ? '@' : '/', query: trigger.query, from: trigger.from } satisfies PluginUiCompletionRequest
          : null} />}
      {makePreflight && makePreflight.sessionId === sessionId && (
        <CindyMakePreflightDialog {...makePreflight} />
      )}
      {planModeEntry && planModeEnabled && (
        <div className="-mb-2 w-full">
          <PlanModeIndicator
            onExit={() => requestPlanModeChange(false)}
            disabled={planModeIndicatorDisabled}
          />
        </div>
      )}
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
      <div ref={paletteAnchorRef} className="relative w-full">
        {bottomDraft && teamDetails}
        {composerRegionVisible && <TaskPetInput anchor={paletteAnchorRef} editor={editor} />}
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
          <ComposerCard
            framed={!showFusedWrapper}
            className={cn(
              COMPOSER_CONTENT_CLASS,
              'max-h-[300px]',
              isCreateAgentVariant && !bottomDraft && 'min-h-[140px]',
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
            {(isDragOver || externalDragOver) && (
              <div
                className={cn(
                  'pointer-events-none absolute inset-0 z-raised',
                  'rounded-xl',
                )}
                style={{
                  backgroundColor: 'var(--drop-overlay-bg)',
                  border: '2px dashed var(--drop-overlay-border)',
                }}
              />
            )}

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
                        {item.screenshot.url ? (
                          <img
                            src={item.screenshot.url}
                            alt=""
                            className="h-9 w-14 shrink-0 rounded-lg border object-cover"
                            style={{ borderColor: 'var(--border-default)' }}
                            draggable={false}
                          />
                        ) : (
                          <span
                            className="flex h-9 w-14 shrink-0 items-center justify-center rounded-lg border"
                            style={{
                              borderColor: 'var(--border-default)',
                              backgroundColor: 'var(--surface-chip)',
                              color: 'var(--text-tertiary)',
                            }}
                          >
                            <ImageIcon className="h-4 w-4" aria-hidden />
                          </span>
                        )}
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

            <ComposerFolderTransfers rows={folderTransfers.rows} onRemove={folderTransfers.remove} />
            {waitingForRemoteModels && <RemoteModelSendWaitNotice onCancel={remoteModelSendWait.cancel} />}
            {(hasAttachments || Boolean(pendingImages?.length)) && (
              <ThumbnailStrip
                attachments={attachments}
                pendingImages={pendingImages}
                onRemove={composerMutationLocked ? () => undefined : removeFile}
                onUpdate={composerMutationLocked ? () => undefined : updateFile}
              />
            )}

            <VoiceInputPointerHintLayer
              active={voiceBusyOnCurrentComposer}
              state={voiceInput.state}
              className="w-full"
            >
              <div
                className="relative w-full"
                data-recommendation-active={showRecommendationOverlay ? 'true' : undefined}
                data-voice-hint-active={voiceHint ? 'true' : undefined}
                data-prompt-preview-active={showPromptPreview ? 'true' : undefined}
              >
                <EditorContent
                  editor={editor}
                  className={cn(
                    'w-[calc(100%+11px)] -mr-[11px]',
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

            {activeGoalDialog && (
              <NewGoalDialog
                key={activeGoalDialog.key}
                open
                onOpenChange={(open) => {
                  if (!open) setSessionGoalDialog((current) => current === activeGoalDialog ? null : current);
                }}
                sessionId={sessionId}
                initialObjective={activeGoalDialog.initialObjective}
                hasExcludedDraftAttachments={hasPreparedOrPendingAttachments || browserComments.length > 0}
                onCreated={() => {
                  if (goalDialogCommit.current?.active !== activeGoalDialog
                    || !isDataOwnerGenerationCurrent(activeGoalDialog.scope.owner)) return;
                  const ed = editorRef.current;
                  if (!ed || ed.isDestroyed) return;
                  draftSaveSchedulerRef.current?.cancel();
                  isRestoringRef.current = true;
                  try {
                    ed.commands.clearContent(true);
                  } finally {
                    isRestoringRef.current = false;
                  }
                  draftRef.current = null;
                  if (storageKey) {
                    clearComposerVoiceDictation(storageKey);
                    const existing = getComposerDraft(storageKey);
                    const preservedAttachments = [...latestAttachmentsRef.current];
                    const preservedComments = [...browserCommentsRef.current];
                    if (
                      preservedAttachments.length > 0 ||
                      preservedComments.length > 0 ||
                      hasPendingFiles ||
                      folderTransfers.hasPending ||
                      hasPendingDraftAttachments(storageKey)
                    ) {
                      saveComposerDraft(
                        storageKey,
                        {
                          text: null,
                          attachments: preservedAttachments,
                          quotes: [],
                          browserComments: preservedComments,
                          ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
                          ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
                        },
                        { silent: true },
                      );
                    } else {
                      clearComposerDraft(storageKey);
                    }
                  }
                }}
              />
            )}
            <div
              className={cn(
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
                )}
              >
                {localAttachmentPickerEnabled && (
                  <input
                    ref={suggestionFileInputRef}
                    type="file"
                    multiple
                    disabled={composerMutationLocked}
                    className="hidden"
                    onClick={() => { pendingFilePicker.current = attachmentState.captureFilePicker?.() ?? addFiles; }}
                    onChange={(event) => {
                      const receive = pendingFilePicker.current ?? addFiles;
                      pendingFilePicker.current = null;
                      const files = Array.from(event.currentTarget.files ?? []);
                      event.currentTarget.value = '';
                      if (files.length > 0) void receive(files);
                    }}
                  />
                )}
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
                <div className={cn('min-w-0 shrink', sessionId && '-ml-1', readOnlySnapshot && 'flex items-center gap-1')}>
                  {localAppToolPolicy ? (
                    <span className="text-xs text-[var(--text-secondary)]">
                      {t(localAppToolPolicy === 'native' ? 'localAgent.nativePermissions' : 'localAgent.clientPermissions')}
                    </span>
                  ) : <PermissionSelector
                    footer={sessionId && !getSessionDeviceId(sessionId) && !deviceLinkDeviceId && !sharedGuest ? <PluginWriteAccessRecovery key={sessionId} sessionId={sessionId} onGranted={onPermissionModeDidChange} /> : undefined}
                    permissionMode={activePermissionMode}
                    readOnlySnapshot={readOnlySnapshot}
                    onPermissionModeChange={handlePermissionSelectorChange}
                    vendorKey={vendorKey}
                    {...(pluginEnginePermissionModes ? { pluginEngineModes: pluginEnginePermissionModes } : {})}
                    deviceId={deviceLinkDeviceId ?? undefined}
                    disabled={permissionControlsDisabled}
                    shortcut={
                      !isCreateAgentVariant && !permissionControlsDisabled
                        ? cyclePermissionShortcut || undefined
                        : undefined
                    }
                    highlightSignal={permissionShortcutHighlightSeq}
                    dense={effectiveDenseToolbar}
                    iconOnly={Boolean(sessionId) || useUltraCompactToolbar}
                    visualVariant={isCreateAgentVariant ? 'create-agent' : 'default'}
                  />}
                </div>
                {pluginUiCandidates.inlineToolbar && (
                  <PluginUiSlot position="composer.toolbar" toolbarGroup="inline" sessionId={sessionId} />
                )}
                {useNarrowToolbar && !useCompactMiddleToolbar && <>{middleToolbarSlot}</>}
              </div>
              {hasPluginToolbar && (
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
                {!hideRuntimeControls ? (
                <div
                  data-session-model-slot={sessionId ? '' : undefined}
                  className={cn(
                    'min-w-[72px] max-w-full', sessionId && 'h-[30px]',
                    allowToolbarWrap ? 'flex-[1_1_72px]' : 'shrink',
                    allowToolbarWrap && hasPluginToolbar && 'w-[72px]',
                    sessionId && sessionModelLoading && 'w-[148px]',
                  )}
                >
                  {modelSelector}
                </div>
                ) : null}
                {leadTeamEntry}
                {draftTeam && (
                  <Button size="xs" variant="secondary" className="px-2 text-12" onClick={draftTeam.onEdit}>
                    {draftTeam.label}
                  </Button>
                )}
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
                        disabled={queueEditBusy}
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
                      disabled={
                        composerEditorLocked ||
                        !editor ||
                        (voiceInput.isBusy && !voiceBusyOnCurrentComposer)
                      }
                      shortcutLabel={voiceInputShortcutLabel}
                      onStart={handleVoiceInputButtonStart}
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
                  <span
                    ref={sendButtonRef}
                    className="inline-flex rounded-full"
                    onMouseDown={(event) => {
                      if (editor?.isFocused) event.preventDefault();
                    }}
                  >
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
                                    : draftModelStatus ?? draftTeam?.sendLabel ?? t('newChat.sendButton.send')
                        }
                        side="top"
                        forceOpen={voiceReleaseToSendActive}
                        controlledOpen={deliveryChoiceAvailable ? false : undefined}
                      >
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
                            label={!mainSlotIsStop && !mainSlotIsVoice && !queueEditActive ? draftTeam?.sendLabel : undefined}
                            ariaLabel={
                              mainSlotIsStop
                                ? undefined
                                : mainSlotIsVoice
                                ? t('bots.voiceMode.startConversation')
                                : queueEditActive
                                ? t('newChat.pendingQueue.editSaveAria')
                                : deliveryChoiceContext
                                  ? t(`newChat.sendButton.${runningDeliveryMode}`)
                                  : [draftTeam?.sendLabel ?? t('newChat.sendButton.send'), draftModelStatus].filter(Boolean).join(' · ')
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
        {!bottomDraft && teamDetails}

        <div
          onMouseEnter={() => setPalettePanelHover(true)}
          onMouseLeave={() => setPalettePanelHover(false)}
        >
          {paletteOpen && trigger.kind === 'slash' && (
            <SlashCommandPalette
              query={trigger.query}
              commands={paletteCommands}
              additionalCommands={pluginSlashCommands}
              showBuddyNewHint={showBuddyNewHint && !inlineSkill && trigger.sigil === '/' && trigger.query === 'new'}
              buddy={slashPaletteBuddy}
              focusedIndex={focusedSlashIndex}
              onFocusedIndexChange={inlineSkill
                ? index => {
                    const command = filteredCommands[index];
                    if (command) setInlineFocus({ name: command.name, keyboard: false });
                  }
                : setSlashFocus}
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
