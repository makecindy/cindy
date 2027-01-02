import type { TurnStopTrigger } from '@cindy/maker-shared/turn-end';
import type { AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { type OutputLimitDetails } from '@cindy/maker-shared';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';

import type { InputHandoffSnapshot } from '@cindy/device-link';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';

import { isStreamingContentOnlyUpdate } from '@/components/chat/streamingMessageProjection';
import type { PlanAnnotation } from '@/components/new-chat/planAnnotations';
import {
  makerChatStore,
  EMPTY_LIGHT_STATE,
  EMPTY_LIVE_TELEMETRY,
  EMPTY_SESSION_STATE,
  EMPTY_TASK_UPDATES,
  type AgentStatus,
  type AgentSwitchIntentRecord,
  type AgentTaskUpdate,
  type AskUserDraft,
  type AskUserViewerState,
  type ChatMessage,
  type ContinuationInFlightProjectionCapability,
  type PendingPermission,
  type PendingAskUser,
  type PendingPluginSetup,
  type PluginSetupCommandInFlight,
  type PluginSetupCommandError,
  type PluginSetupInlineFormValues,
  type PluginSetupViewerState,
  type PendingIssueConfirm,
  type PendingRenameSessionsConfirm,
  type PendingGhostGrantConfirm,
  type PendingRemoteDesktopConfirmation,
  type PendingPlanReview,
  type PlanViewerState,
  type QueueItemContentUpdate,
  type QueuedMessage,
  type SessionChatLightState,
  type SessionChatState,
  type SessionLiveTelemetry,
} from '@/lib/makerChatStore';
import type { ChatDisplaySnapshot } from '@/components/chat/ChatDisplaySnapshotContext';
import { clampReorderAcrossStop } from '@/components/new-chat/pendingQueueHold';
import { hasComposerPlanObscuringPrompt, isPlanTurnWorking } from '@/features/cc-agent/lib/planTurnActivity';
import type { AttachedFile, MentionedResource } from '@/lib/fileTypes';
import type { PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import { createLogger } from '@/lib/logger';
import { isRemoteSessionSticky } from '@/lib/makerTransport';
import type { UsageLimitRecoveryHint } from '@/lib/usageLimitRecovery';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';

const log = createLogger('UseCCAgentChat');

export type {
  AgentStatus,
  AgentTaskUpdate,
  AskUserDraft,
  AskUserViewerState,
  ChatMessage,
  ContinuationInFlightProjectionCapability,
  PendingPermission,
  PendingAskUser,
  PendingPlanReview,
  PendingRenameSessionsConfirm,
  PendingGhostGrantConfirm,
  PlanViewerState,
  QueuedMessage,
};

interface UseCCAgentChatReturn {
  agentSwitchIntent: AgentSwitchIntentRecord | null;
  messages: ChatMessage[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
  agentStatus: AgentStatus;
  isStreaming: boolean;
  isPlanTurnWorking: boolean;
  showComposerPlan: boolean;
  isAgentBusy: boolean;
  pendingQueueLength: number;
  pendingQueue: QueuedMessage[];
  unsentInputs?: SessionChatState['unsentInputs'];
  steeringQueueClientIds: string[];
  steerUnsupported: boolean;
  queueHoldPerMessage: boolean;
  queuePaused: boolean;
  queueEditLocks: string[];
  queueInteractionLocks: string[];
  queueAbortPending: boolean;
  queueExpanded: boolean;
  setQueueExpanded: (expanded: boolean) => void;
  setQueueHold: (clientId: string | null, releaseClientId?: string) => void;
  resumeQueue: () => void;
  moveQueueItem: (clientId: string, targetIndex: number) => void;
  setQueueInteractionLock: (lockId: string, locked: boolean) => void;
  setQueueEditLock: (clientId: string, locked: boolean) => void;
  removeFromQueue: (clientId: string) => void;
  updateQueueItemContent: (clientId: string, update: QueueItemContentUpdate) => Promise<boolean>;
  sendMessage: (
    text: string,
    model: string,
    effort: string,
    permissionMode: string,
    workingDir: string,
    files?: AttachedFile[],
    mentions?: MentionedResource[],
    opts?: {
      vendorOptions?: Record<string, unknown>;
      quotesEncoded?: boolean;
      agentReferences?: AgentInputReference[];
      pastedTextRanges?: PastedTextRange[];
      slashCommandRanges?: SlashCommandRange[];
      replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
      firstMessageIdentity?: { clientId: string; createdAt: string };
      beforeEnqueue?: () => Promise<boolean>;
      onInputCreated?: (clientId: string) => void;
      onRemoteAccepted?: () => void;
      onRemoteCleared?: (delivered: boolean) => void;
      onLocalInputRejected?: () => void;
      onRemoteInputRejected?: () => void;
      onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
      annotationBurnFailure?: 'abort';
    },
  ) => Promise<boolean>;
  compactSession: (
    model: string,
    effort: string,
    permissionMode: string,
    workingDir: string,
    opts?: { vendorOptions?: Record<string, unknown> },
  ) => Promise<boolean>;
  steerMessage: (
    text: string,
    model: string,
    effort: string,
    permissionMode: string,
    workingDir: string,
    files?: AttachedFile[],
    mentions?: MentionedResource[],
    opts?: {
      vendorOptions?: Record<string, unknown>;
      quotesEncoded?: boolean;
      agentReferences?: AgentInputReference[];
      pastedTextRanges?: PastedTextRange[];
      slashCommandRanges?: SlashCommandRange[];
      replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
      beforeEnqueue?: () => Promise<boolean>;
      onInputCreated?: (clientId: string) => void;
      onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
      annotationBurnFailure?: 'abort';
    },
  ) => Promise<boolean>;
  steerQueuedMessage: (clientId: string) => Promise<boolean>;
  stopSession: (trigger: TurnStopTrigger) => void;
  clearSession: () => void;
  clearError: () => Promise<boolean>;
  cancelUsageLimitWait: () => void;
  retryLastError: (
    confirmedRecoveryClientId?: string,
    expected?: { expectedQueueHeadClientId: string; expectedSwitchRevision: number },
  ) => Promise<void>;
  continueAfterSilentStop: () => Promise<void>;
  insertSystemCard: (
    cardType: 'help' | 'cost' | 'context' | 'pwd' | 'status' | 'cmd' | 'learn',
    data?: Record<string, unknown>,
  ) => string | null;
  updateLastSystemCardData: (patch: Record<string, unknown>) => void;
  updateSystemCardData: (clientId: string, patch: Record<string, unknown>) => void;
  error: string | null;
  usageLimitRecovery: UsageLimitRecoveryHint | null;
  errorSourceProviderId?: string;
  errorReason: string | null;
  actionRequired?: AcpActionRequiredDetails;
  reconnectHandoff?: ChatMessage['reconnectHandoff'];
  toolLoop: ToolLoopErrorDetails | null;
  outputLimit: OutputLimitDetails | null;
  errorIsRecoverable: boolean;
  errorRetryText: string | null;
  activeTurnRecovery: boolean;
  queueHeadRetry: boolean;
  inputNotDispatched: boolean;
  blockedQueueHeadClientId: string | null;
  failedLocalCodexProviderId?: string;
  worktreeRestoreRecheckKey: string | null;
  errorCanContinue?: boolean;
  errorInstanceId?: string;
  errorPersistId: string | null;
  liveErrorPersistedRow: ChatMessage | null;
  liveErrorPersistedRowPending: boolean;
  disposedErrorPersistId: string | null;
  credentialSwitchWait: { clientId?: string; blockedBySessionIds: string[] } | null;
  usageLimitWait: { resumeAt: number } | null;
  networkRecoveryWait: { expiresAt: number; reason?: 'network' | 'remote-device' } | null;
  continuationInFlightClientId: string | null;
  continuationTurnClientId: string | null;
  continuationInFlightProjectionCapability: ContinuationInFlightProjectionCapability;
  loadOlderMessages: (automatic?: boolean) => Promise<boolean>;
  isLoadingMore: boolean;
  hasMoreMessages: boolean;
  historyWindowHasIsland: boolean;
  pendingPermission: PendingPermission | null;
  respondToPermission: (result: CCAgentPermissionResult) => void;
  pendingAskUser: PendingAskUser | null;
  pendingAskUserQueue?: PendingAskUser[];
  selectAskUserQuestion: (requestId: string) => void;
  pendingPluginSetup: PendingPluginSetup | null;
  pluginSetupViewerState: PluginSetupViewerState;
  pluginSetupCommandInFlight: PluginSetupCommandInFlight | null;
  pluginSetupCommandError: PluginSetupCommandError | null;
  setPluginSetupViewerState: (next: PluginSetupViewerState) => void;
  respondToPluginSetup: (
    requestId: string,
    action: 'run_action' | 'submit_form' | 'cancel',
    actionId?: string,
    values?: PluginSetupInlineFormValues,
  ) => void;
  askUserViewerState: AskUserViewerState;
  setAskUserViewerState: (next: AskUserViewerState) => void;
  askUserDraft: AskUserDraft | null;
  setAskUserDraft: (next: AskUserDraft | null) => void;
  answerUserQuestion: (
    requestId: string,
    answers: Record<string, string>,
    optionsOrAttachments?: AttachedFile[] | { dismissed?: boolean; skippedKeys?: string[]; attachments?: AttachedFile[] },
  ) => void;
  pendingPlanReview: PendingPlanReview | null;
  setPlanReviewAnnotations: (requestId: string, annotations: PlanAnnotation[]) => void;
  respondToPlanReview: (requestId: string, approved: boolean, feedback?: string) => void;
  cancelPlanReview: (requestId: string) => void;
  pendingIssueConfirm: PendingIssueConfirm | null;
  respondToIssueConfirm: (
    result:
      | {
          confirmed: true;
          title: string;
          body: string;
          type: 'bug' | 'feature';
          submissionIdentity: PendingIssueConfirm['submissionIdentity'];
          publicName?: string;
          uiLanguage: string;
        }
      | { confirmed: false },
  ) => void;
  pendingRenameSessionsConfirm: PendingRenameSessionsConfirm | null;
  respondToRenameSessionsConfirm: (result: { confirmed: true } | { confirmed: false }) => void;
  pendingGhostGrantConfirm: PendingGhostGrantConfirm | null;
  pendingRemoteDesktopConfirmation: PendingRemoteDesktopConfirmation | null;
  pendingInputHandoff: InputHandoffSnapshot | null;
  respondToGhostGrantConfirm: (
    requestId: string,
    result: { confirmed: true; allowDirs?: boolean } | { confirmed: false },
  ) => void;
  planViewerState: PlanViewerState;
  setPlanViewerState: (state: PlanViewerState) => void;
  updatePlanContent: (
    requestId: string,
    planFilePath: string,
    content: string,
    onWriteError?: (message: string) => void,
  ) => void;
  lastExpandedPlanViewerState: 'expanded' | 'half' | 'edit';
  historyLoaded: boolean;
  historyReadSource?: SessionChatState['historyReadSource'];
  isFirstMessage: boolean;
  fastMode: boolean | 'ultrafast';
  setFastMode: (enabled: boolean | 'ultrafast', sourceRemoteDeviceId?: string) => Promise<void>;
  resetFastMode: () => Promise<void>;
  planModeEnabled: boolean;
  setPlanMode: (enabled: boolean) => Promise<void>;
  chatDisplaySnapshot: ChatDisplaySnapshot;
}

const NOOP_UNSUBSCRIBE = () => {};

interface UseCCAgentChatOptions {
  chatRealtime?: boolean;
  streamTextToShell?: boolean;
}

interface FrozenSnapshotRef {
  sessionId: string;
  snapshot: SessionChatState;
}

export function useLiveChatHeavySnapshot(
  sessionId: string | undefined,
  chatRealtime: boolean,
): SessionChatState {
  return useHeavyChatSnapshot(sessionId, chatRealtime, true);
}

function useHeavyChatSnapshot(
  sessionId: string | undefined,
  chatRealtime: boolean,
  streamTextToShell: boolean,
): SessionChatState {
  const frozenRef = useRef<FrozenSnapshotRef | null>(null);
  const shellMetadataRef = useRef<FrozenSnapshotRef | null>(null);
  const subscribeHeavy = useCallback(
    (cb: () => void) =>
      sessionId && chatRealtime ? makerChatStore.subscribe(sessionId, cb) : NOOP_UNSUBSCRIBE,
    [chatRealtime, sessionId],
  );
  const getHeavySnapshot = useCallback(() => {
    if (!sessionId) return EMPTY_SESSION_STATE;
    if (!chatRealtime) {
      const frozen = frozenRef.current;
      if (frozen?.sessionId === sessionId) return frozen.snapshot;
    }
    const live = makerChatStore.getSnapshot(sessionId);
    if (!streamTextToShell) {
      const prev = shellMetadataRef.current;
      if (
        prev?.sessionId === sessionId &&
        prev.snapshot.historyLoaded === live.historyLoaded &&
        prev.snapshot.hasMoreMessages === live.hasMoreMessages &&
        prev.snapshot.historyReadSource === live.historyReadSource &&
        prev.snapshot.taskUpdates === live.taskUpdates &&
        isStreamingContentOnlyUpdate(prev.snapshot.messages, live.messages)
      ) {
        return prev.snapshot;
      }
      shellMetadataRef.current = { sessionId, snapshot: live };
    }
    return live;
  }, [chatRealtime, sessionId, streamTextToShell]);
  const state = useSyncExternalStore(subscribeHeavy, getHeavySnapshot, getHeavySnapshot);

  useLayoutEffect(() => {
    if (!sessionId) {
      frozenRef.current = null;
      shellMetadataRef.current = null;
      return;
    }
    if (chatRealtime || frozenRef.current?.sessionId !== sessionId) {
      frozenRef.current = { sessionId, snapshot: state };
    }
    if (streamTextToShell || shellMetadataRef.current?.sessionId !== sessionId) {
      shellMetadataRef.current = { sessionId, snapshot: state };
    }
  }, [chatRealtime, sessionId, state, streamTextToShell]);

  return state;
}

export function useLiveSessionTelemetry(
  sessionId: string | undefined,
  enabled = true,
): SessionLiveTelemetry {
  const frozenRef = useRef<{ sessionId: string; snapshot: SessionLiveTelemetry } | null>(null);
  const subscribeTelemetry = useCallback(
    (cb: () => void) =>
      sessionId && enabled && typeof makerChatStore.subscribeLiveTelemetry === 'function'
        ? makerChatStore.subscribeLiveTelemetry(sessionId, cb)
        : NOOP_UNSUBSCRIBE,
    [enabled, sessionId],
  );
  const getTelemetrySnapshot = useCallback(() => {
    if (!sessionId || typeof makerChatStore.getLiveTelemetrySnapshot !== 'function') {
      return EMPTY_LIVE_TELEMETRY;
    }
    if (!enabled) {
      const frozen = frozenRef.current;
      if (frozen?.sessionId === sessionId) return frozen.snapshot;
    }
    return makerChatStore.getLiveTelemetrySnapshot(sessionId);
  }, [enabled, sessionId]);
  const telemetry = useSyncExternalStore(
    subscribeTelemetry,
    getTelemetrySnapshot,
    getTelemetrySnapshot,
  );

  useLayoutEffect(() => {
    if (!sessionId) {
      frozenRef.current = null;
      return;
    }
    if (enabled || frozenRef.current?.sessionId !== sessionId) {
      frozenRef.current = { sessionId, snapshot: telemetry };
    }
  }, [enabled, sessionId, telemetry]);

  return telemetry;
}

function useLiveChatLightState(
  sessionId: string | undefined,
  streamTextToShell: boolean,
): SessionChatLightState {
  const useShellLight =
    !streamTextToShell &&
    typeof makerChatStore.subscribeShellLight === 'function' &&
    typeof makerChatStore.getShellLightSnapshot === 'function';
  const subscribeLight = useCallback(
    (cb: () => void) =>
      sessionId
        ? useShellLight
          ? makerChatStore.subscribeShellLight(sessionId, cb)
          : makerChatStore.subscribeLight(sessionId, cb)
        : NOOP_UNSUBSCRIBE,
    [sessionId, useShellLight],
  );
  const getLightSnapshot = useCallback(
    () =>
      sessionId
        ? useShellLight
          ? makerChatStore.getShellLightSnapshot(sessionId)
          : makerChatStore.getLightSnapshot(sessionId)
        : EMPTY_LIGHT_STATE,
    [sessionId, useShellLight],
  );
  return useSyncExternalStore(subscribeLight, getLightSnapshot, getLightSnapshot);
}

export function useCCAgentChat(
  sessionId: string | undefined,
  onTitleUpdate?: () => void,
  options: UseCCAgentChatOptions = {},
): UseCCAgentChatReturn {
  const chatRealtime = options.chatRealtime ?? true;
  const streamTextToShell = options.streamTextToShell ?? true;
  const heavyState = useHeavyChatSnapshot(sessionId, chatRealtime, streamTextToShell);
  const lightState = useLiveChatLightState(sessionId, streamTextToShell);
  const chatDisplaySnapshot = useMemo<ChatDisplaySnapshot>(
    () => ({
      sessionId,
      chatRealtime,
      messages: heavyState.messages,
      historyLoaded: heavyState.historyLoaded,
      hasMoreMessages: heavyState.hasMoreMessages,
    }),
    [chatRealtime, heavyState, sessionId],
  );

  useEffect(() => {
    if (!sessionId) return;
    makerChatStore.setTitleUpdateCallback(sessionId, onTitleUpdate);
    return () => {
      makerChatStore.setTitleUpdateCallback(sessionId, undefined);
    };
  }, [sessionId, onTitleUpdate]);

  useEffect(() => {
    if (!sessionId) return;
    const dispose = makerChatStore.enterView(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    return dispose;
  }, [sessionId]);

  const sendMessage = useCallback(
    (
      text: string,
      model: string,
      effort: string,
      permissionMode: string,
      workingDir: string,
      files?: AttachedFile[],
      mentions?: MentionedResource[],
      opts?: {
        vendorOptions?: Record<string, unknown>;
        quotesEncoded?: boolean;
        agentReferences?: AgentInputReference[];
        pastedTextRanges?: PastedTextRange[];
        slashCommandRanges?: SlashCommandRange[];
        replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
        firstMessageIdentity?: { clientId: string; createdAt: string };
        beforeEnqueue?: () => Promise<boolean>;
        onInputCreated?: (clientId: string) => void;
        onRemoteAccepted?: () => void;
        onRemoteCleared?: (delivered: boolean) => void;
        onLocalInputRejected?: () => void;
        onRemoteInputRejected?: () => void;
        onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
        annotationBurnFailure?: 'abort';
      },
    ): Promise<boolean> => {
      if (!sessionId) return Promise.resolve(false);
      return makerChatStore.sendMessage(
        sessionId,
        text,
        model,
        effort,
        permissionMode,
        workingDir,
        files,
        mentions,
        opts,
      );
    },
    [sessionId],
  );

  const compactSession = useCallback(
    (
      model: string,
      effort: string,
      permissionMode: string,
      workingDir: string,
      opts?: { vendorOptions?: Record<string, unknown> },
    ) => {
      if (!sessionId) return Promise.resolve(false);
      return makerChatStore.compactSession(
        sessionId,
        model,
        effort,
        permissionMode,
        workingDir,
        opts,
      );
    },
    [sessionId],
  );

  const steerMessage = useCallback(
    (
      text: string,
      model: string,
      effort: string,
      permissionMode: string,
      workingDir: string,
      files?: AttachedFile[],
      mentions?: MentionedResource[],
      opts?: {
        vendorOptions?: Record<string, unknown>;
        quotesEncoded?: boolean;
        agentReferences?: AgentInputReference[];
        pastedTextRanges?: PastedTextRange[];
        slashCommandRanges?: SlashCommandRange[];
        replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
        beforeEnqueue?: () => Promise<boolean>;
        onInputCreated?: (clientId: string) => void;
        onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
        annotationBurnFailure?: 'abort';
      },
    ) => {
      if (!sessionId) return Promise.resolve(false);
      return makerChatStore.steerMessage(
        sessionId,
        text,
        model,
        effort,
        permissionMode,
        workingDir,
        files,
        mentions,
        opts,
      );
    },
    [sessionId],
  );

  const steerQueuedMessage = useCallback(
    (clientId: string) => {
      if (!sessionId) return Promise.resolve(false);
      return makerChatStore.steerQueuedMessage(sessionId, clientId);
    },
    [sessionId],
  );

  const stopSession = useCallback((trigger: TurnStopTrigger) => {
    if (!sessionId) return;
    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true, stopTrigger: trigger });
  }, [sessionId]);

  const clearSession = useCallback(() => {
    if (!sessionId) return;
    makerChatStore.clearSession(sessionId);
  }, [sessionId]);

  const clearError = useCallback((): Promise<boolean> => {
    if (!sessionId) return Promise.resolve(false);
    return makerChatStore.clearError(sessionId);
  }, [sessionId]);

  const cancelUsageLimitWait = useCallback(() => {
    if (!sessionId) return;
    makerChatStore.cancelUsageLimitWait(sessionId);
  }, [sessionId]);

  const continueAfterSilentStop = useCallback((): Promise<void> => (
    sessionId ? makerChatStore.continueAfterSilentStop(sessionId) : Promise.resolve()
  ), [sessionId]);

  const retryLastError = useCallback((
    confirmedRecoveryClientId?: string,
    expected?: { expectedQueueHeadClientId: string; expectedSwitchRevision: number },
  ) => {
    if (!sessionId) return Promise.resolve();
    return makerChatStore.retryLastError(
      sessionId,
      expected,
      confirmedRecoveryClientId ? { ownerConfirmed: true, confirmedRecoveryClientId } : undefined,
    );
  }, [sessionId]);

  const insertSystemCard = useCallback(
    (
      cardType: 'help' | 'cost' | 'context' | 'pwd' | 'status' | 'cmd' | 'learn',
      data?: Record<string, unknown>,
    ) => {
      if (!sessionId) return null;
      return makerChatStore.insertSystemCard(sessionId, cardType, data);
    },
    [sessionId],
  );

  const updateLastSystemCardData = useCallback(
    (patch: Record<string, unknown>) => {
      if (!sessionId) return;
      makerChatStore.updateLastSystemCardData(sessionId, patch);
    },
    [sessionId],
  );

  const updateSystemCardData = useCallback(
    (clientId: string, patch: Record<string, unknown>) => {
      if (!sessionId) return;
      makerChatStore.updateSystemCardData(sessionId, clientId, patch);
    },
    [sessionId],
  );

  const loadOlderMessages = useCallback((automatic = false): Promise<boolean> => {
    if (!sessionId) return Promise.resolve(false);
    return makerChatStore.loadOlderMessages(sessionId, automatic);
  }, [sessionId]);

  const permissionRequestId = lightState.pendingPermission?.requestId;
  const respondToPermission = useCallback(
    (result: CCAgentPermissionResult) => {
      if (!sessionId || !permissionRequestId) return;
      makerChatStore.respondToPermission(sessionId, result, { requestId: permissionRequestId });
    },
    [sessionId, permissionRequestId],
  );

  const respondToIssueConfirm = useCallback(
    (
      result:
        | {
            confirmed: true;
            title: string;
            body: string;
            type: 'bug' | 'feature';
            submissionIdentity: PendingIssueConfirm['submissionIdentity'];
            publicName?: string;
            uiLanguage: string;
          }
        | { confirmed: false },
    ) => {
      if (!sessionId) return;
      makerChatStore.respondToIssueConfirm(sessionId, result);
    },
    [sessionId],
  );

  const respondToRenameSessionsConfirm = useCallback(
    (result: { confirmed: true } | { confirmed: false }) => {
      if (!sessionId) return;
      makerChatStore.respondToRenameSessionsConfirm(sessionId, result);
    },
    [sessionId],
  );

  const respondToGhostGrantConfirm = useCallback(
    (
      requestId: string,
      result: { confirmed: true; allowDirs?: boolean } | { confirmed: false },
    ) => {
      if (!sessionId) return;
      makerChatStore.respondToGhostGrantConfirm(sessionId, requestId, result);
    },
    [sessionId],
  );

  const answerUserQuestion = useCallback(
    (
      requestId: string,
      answers: Record<string, string>,
      optionsOrAttachments?: AttachedFile[] | { dismissed?: boolean; skippedKeys?: string[]; attachments?: AttachedFile[] },
    ) => {
      if (!sessionId) return;
      makerChatStore.answerUserQuestion(sessionId, requestId, answers, optionsOrAttachments);
    },
    [sessionId],
  );

  const respondToPluginSetup = useCallback(
    (
      requestId: string,
      action: 'run_action' | 'submit_form' | 'cancel',
      actionId?: string,
      values?: PluginSetupInlineFormValues,
    ) => {
      if (!sessionId) return;
      makerChatStore.respondToPluginSetup(sessionId, requestId, action, actionId, values);
    },
    [sessionId],
  );

  const cancelPlanReview = useCallback(
    (requestId: string) => {
      if (!sessionId) return;
      makerChatStore.cancelPlanReview(sessionId, requestId);
    },
    [sessionId],
  );

  const respondToPlanReview = useCallback(
    (requestId: string, approved: boolean, feedback?: string) => {
      if (!sessionId) return;
      makerChatStore.respondToPlanReview(sessionId, requestId, approved, feedback);
    },
    [sessionId],
  );

  const setPlanReviewAnnotations = useCallback(
    (requestId: string, annotations: PlanAnnotation[]) => {
      if (sessionId) makerChatStore.setPlanReviewAnnotations(sessionId, requestId, annotations);
    },
    [sessionId],
  );

  const setPlanViewerState = useCallback(
    (next: PlanViewerState) => {
      if (!sessionId) return;
      makerChatStore.setPlanViewerState(sessionId, next);
    },
    [sessionId],
  );

  const setAskUserViewerState = useCallback(
    (next: AskUserViewerState) => {
      if (!sessionId) return;
      makerChatStore.setAskUserViewerState(sessionId, next);
    },
    [sessionId],
  );

  const setPluginSetupViewerState = useCallback(
    (next: PluginSetupViewerState) => {
      if (!sessionId) return;
      makerChatStore.setPluginSetupViewerState(sessionId, next);
    },
    [sessionId],
  );

  const selectAskUserQuestion = useCallback((requestId: string) => {
    if (sessionId) makerChatStore.selectAskUserQuestion(sessionId, requestId);
  }, [sessionId]);

  const setAskUserDraft = useCallback(
    (next: AskUserDraft | null) => {
      if (!sessionId) return;
      makerChatStore.setAskUserDraft(sessionId, next);
    },
    [sessionId],
  );

  const planWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (planWriteTimerRef.current) clearTimeout(planWriteTimerRef.current);
    };
  }, []);

  const updatePlanContent = useCallback(
    (
      requestId: string,
      planFilePath: string,
      content: string,
      onWriteError?: (message: string) => void,
    ) => {
      if (!sessionId) return;
      makerChatStore.updatePendingPlanReviewContent(sessionId, requestId, content);

      if (planWriteTimerRef.current) clearTimeout(planWriteTimerRef.current);
      if (isRemoteSessionSticky(sessionId)) return;
      if (!planFilePath && (window.electronAPI.hostClientMode !== false || !window.electronAPI.maker.writePlanFile)) return;
      planWriteTimerRef.current = setTimeout(() => {
        planWriteTimerRef.current = null;
        if (isRemoteSessionSticky(sessionId)) return;
        window.electronAPI.maker
          .writePlanFile({ sessionId, requestId, planFilePath: planFilePath ?? '', content })
          .then((result) => {
            if (!result.success) {
              const msg = result.error || 'Failed to save plan';
              log.error('writePlanFile failed:', msg);
              onWriteError?.(msg);
            }
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            log.error('writePlanFile threw:', err);
            onWriteError?.(msg);
          });
      }, 500);
    },
    [sessionId],
  );

  const setFastMode = useCallback(
    async (enabled: boolean | 'ultrafast', sourceRemoteDeviceId?: string) => {
      if (!sessionId) return;
      await makerChatStore.setFastMode(sessionId, enabled, sourceRemoteDeviceId);
    },
    [sessionId],
  );

  const resetFastMode = useCallback(async () => {
    if (!sessionId) return;
    await makerChatStore.resetFastMode(sessionId);
  }, [sessionId]);

  const setPlanMode = useCallback(
    async (enabled: boolean) => {
      if (!sessionId) return;
      await makerChatStore.setPlanMode(sessionId, enabled);
    },
    [sessionId],
  );

  const pendingQueueLength = lightState.pendingQueue.length;
  const hasPendingSteer = lightState.steeringQueueClientIds.length > 0;
  const isAgentBusy =
    lightState.isStreaming ||
    lightState.agentStatus.isRunning ||
    hasPendingSteer ||
    (lightState.pendingTaskWake > 0 && sessionId && !isRemoteSessionSticky(sessionId) && !makerChatStore.getSnapshot(sessionId)?.remoteHostId) ||
    (sessionId != null && makerChatStore.hasBackgroundAgentWork(sessionId)) ||
    (pendingQueueLength > 0 && !isQueueEffectivelyPaused(lightState)
      && lightState.blockedQueueHeadClientId === null);

  const setQueueExpanded = useCallback(
    (expanded: boolean) => {
      if (!sessionId) return;
      makerChatStore.setQueueExpanded(sessionId, expanded);
    },
    [sessionId],
  );

  const resumeQueue = useCallback(() => {
    if (!sessionId) return;
    makerChatStore.resumeQueue(sessionId);
  }, [sessionId]);

  const setQueueHold = useCallback(
    (clientId: string | null, releaseClientId?: string) => {
      if (!sessionId) return;
      makerChatStore.setQueueHold(sessionId, clientId, releaseClientId);
    },
    [sessionId],
  );

  const moveQueueItem = useCallback(
    (clientId: string, targetIndex: number) => {
      if (!sessionId) return;
      makerChatStore.moveQueueItem(
        sessionId,
        clientId,
        clampReorderAcrossStop(lightState.pendingQueue, clientId, targetIndex, lightState.queueHoldPerMessage),
      );
    },
    [sessionId, lightState.pendingQueue, lightState.queueHoldPerMessage],
  );

  const setQueueInteractionLock = useCallback(
    (lockId: string, locked: boolean) => {
      if (!sessionId) return;
      makerChatStore.setQueueInteractionLock(sessionId, lockId, locked);
    },
    [sessionId],
  );

  const setQueueEditLock = useCallback(
    (clientId: string, locked: boolean) => {
      if (!sessionId) return;
      makerChatStore.setQueueEditLock(sessionId, clientId, locked);
    },
    [sessionId],
  );

  const removeFromQueue = useCallback(
    (clientId: string) => {
      if (!sessionId) return;
      makerChatStore.removeFromQueue(sessionId, clientId);
    },
    [sessionId],
  );

  const updateQueueItemContent = useCallback(
    (clientId: string, update: QueueItemContentUpdate) => {
      if (!sessionId) return Promise.resolve(false);
      return makerChatStore.updateQueueItemContent(sessionId, clientId, update);
    },
    [sessionId],
  );

  return {
    agentSwitchIntent: lightState.agentSwitchIntent,
    messages: heavyState.messages,
    taskUpdates: heavyState.taskUpdates ?? EMPTY_TASK_UPDATES,
    agentStatus: lightState.agentStatus,
    isStreaming: lightState.isStreaming,
    isPlanTurnWorking: isPlanTurnWorking(lightState),
    showComposerPlan: !hasComposerPlanObscuringPrompt(lightState),
    isAgentBusy,
    pendingQueueLength,
    pendingQueue: lightState.pendingQueue,
    unsentInputs: lightState.unsentInputs,
    steeringQueueClientIds: lightState.steeringQueueClientIds,
    steerUnsupported: lightState.steerUnsupported,
    queueHoldPerMessage: lightState.queueHoldPerMessage,
    queuePaused: lightState.queuePaused,
    queueEditLocks: lightState.queueEditLocks,
    queueInteractionLocks: lightState.queueInteractionLocks,
    queueAbortPending: lightState.queueAbortPending,
    queueExpanded: lightState.queueExpanded,
    setQueueExpanded,
    resumeQueue,
    setQueueHold,
    moveQueueItem,
    setQueueInteractionLock,
    setQueueEditLock,
    removeFromQueue,
    updateQueueItemContent,
    sendMessage,
    compactSession,
    steerMessage,
    steerQueuedMessage,
    stopSession,
    clearSession,
    clearError,
    cancelUsageLimitWait,
    retryLastError,
    continueAfterSilentStop,
    insertSystemCard,
    updateLastSystemCardData,
    updateSystemCardData,
    error: lightState.error ?? lightState.recoverableError,
    usageLimitRecovery:
      lightState.error || lightState.recoverableError ? (lightState.usageLimitRecovery ?? null) : null,
    errorSourceProviderId: lightState.error ? lightState.errorSourceProviderId : undefined,
    errorReason:
      lightState.error != null
        ? (lightState.errorReason ?? null)
        : lightState.recoverableError != null
          ? (lightState.errorReason ?? null)
          : null,
    reconnectHandoff: lightState.error ? lightState.reconnectHandoff : undefined,
    actionRequired: lightState.error ? lightState.actionRequired : undefined,
    toolLoop: lightState.error ? (lightState.toolLoop ?? null) : null,
    outputLimit: lightState.error ? (lightState.outputLimit ?? null) : null,
    errorIsRecoverable: !lightState.error && lightState.recoverableError != null,
    errorRetryText: lightState.errorRetryText,
    activeTurnRecovery: lightState.activeTurnRecovery,
    queueHeadRetry: lightState.queueHeadRetry,
    inputNotDispatched: lightState.inputNotDispatched,
    blockedQueueHeadClientId: lightState.blockedQueueHeadClientId,
    failedLocalCodexProviderId: lightState.failedLocalCodexProviderId,
    worktreeRestoreRecheckKey: lightState.worktreeRestoreRecheckKey,
    errorCanContinue: lightState.errorCanContinue,
    errorInstanceId: lightState.errorInstanceId,
    errorPersistId: lightState.errorPersistId,
    liveErrorPersistedRow: lightState.liveErrorPersistedRow,
    liveErrorPersistedRowPending: lightState.liveErrorPersistedRowPending === true,
    disposedErrorPersistId: lightState.disposedErrorPersistId,
    credentialSwitchWait: lightState.credentialSwitchWait,
    usageLimitWait: lightState.error ? (lightState.usageLimitWait ?? null) : null,
    networkRecoveryWait: lightState.error ? (lightState.networkRecoveryWait ?? null) : null,
    continuationInFlightClientId: lightState.continuationInFlightClientId,
    continuationTurnClientId: lightState.continuationTurnClientId,
    continuationInFlightProjectionCapability: lightState.continuationInFlightProjectionCapability,
    loadOlderMessages,
    isLoadingMore: lightState.isLoadingMore,
    hasMoreMessages: lightState.hasMoreMessages,
    historyWindowHasIsland: lightState.historyWindowHasIsland === true,
    pendingPermission: lightState.pendingPermission,
    respondToPermission,
    pendingAskUser: lightState.pendingAskUser,
    pendingAskUserQueue: lightState.pendingAskUserQueue,
    selectAskUserQuestion,
    pendingPluginSetup: lightState.pendingPluginSetup,
    pluginSetupViewerState: lightState.pluginSetupViewerState,
    pluginSetupCommandInFlight: lightState.pluginSetupCommandInFlight,
    pluginSetupCommandError: lightState.pluginSetupCommandError,
    setPluginSetupViewerState,
    respondToPluginSetup,
    askUserViewerState: lightState.askUserViewerState,
    setAskUserViewerState,
    askUserDraft: lightState.askUserDraft,
    setAskUserDraft,
    answerUserQuestion,
    pendingPlanReview: lightState.pendingPlanReview,
    setPlanReviewAnnotations,
    respondToPlanReview,
    cancelPlanReview,
    pendingIssueConfirm: lightState.pendingIssueConfirm,
    respondToIssueConfirm,
    pendingRenameSessionsConfirm: lightState.pendingRenameSessionsConfirm,
    respondToRenameSessionsConfirm,
    pendingGhostGrantConfirm: lightState.pendingGhostGrantConfirm,
    pendingRemoteDesktopConfirmation: lightState.pendingRemoteDesktopConfirmation,
    pendingInputHandoff: lightState.pendingInputHandoff,
    respondToGhostGrantConfirm,
    planViewerState: lightState.planViewerState,
    setPlanViewerState,
    updatePlanContent,
    lastExpandedPlanViewerState: lightState.lastExpandedPlanViewerState,
    historyLoaded: lightState.historyLoaded,
    historyReadSource: heavyState.historyReadSource,
    isFirstMessage: lightState.isFirstMessage,
    fastMode: lightState.fastMode,
    setFastMode,
    resetFastMode,
    planModeEnabled: lightState.planModeEnabled,
    setPlanMode,
    chatDisplaySnapshot,
  };
}
