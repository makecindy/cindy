import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { PlanOrcaRosterNote } from './orcaTeamRosterNote.js';
import type { DirectInputRecoveryReceipt } from './agent-input-coordinator.js';
import { sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import { createQueuedAcceptedCallbacks, type QueuedAcceptedCallbackContext } from './queuedAcceptedCallbacks.js';
import {
  formatAgentMessage,
  formatOrcaCommunicationMessage,
  formatOrcaReportNotice,
  normalizeOrcaReportOutcome,
  normalizeOrcaReportSummary,
  shouldSendOrcaReportNotice,
  type OrcaReportOutcome,
} from '@cindy/orca-workflow';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT } from '@cindy/maker-core';
import { restoreDelegatedAutoReviewIntent, type AutoReviewHistory } from './autoReviewUserIntent.js';
import type { AgentKind, EngineKind, SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';

import type {
  AgentInputCreateOpts,
  AgentInputQueuedMessage,
  AgentInputSerializedFile,
  OrcaPeerDelivery,
} from '../../shared/agentInputQueue.js';
import { createLogger } from '../logger.js';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import { whenUserPromptInvalidationSettled } from '../maker-host/user-prompt-runtime-invalidation.js';
import type {
  CollabDispatchFailureOutcome,
  CollabDispatchQueuedOutcome,
  CollabDispatchSuccessOutcome,
  CollabDirectDispatchResult,
} from './collabSendOutcome.js';
import { resolveCollabDispatchResult } from './collabSendOutcome.js';
import type {
  AgentInputSendOpts,
  AgentInputSendResult,
  ControlSteerDetailOutcome,
  ControlSteerOutcome,
  PeerDeliveryReceiptState,
} from './agent-input-coordinator.js';
import { isOrcaPeerCollabEnabled } from './orcaPeerCollabMode.js';
import { formatOrcaPeerAgentText, rebuildQueuedOrcaPeerMessage } from './orcaTurnAttribution.js';
import { runAcceptedCallback, runAcceptedRollback } from './acceptedCallbackRunner.js';
import { prependHandoffToUserMessage, prependNoteToWireUserMessage } from './agentHandoff.js';

const defaultLog = createLogger('maker-ipc');

type OrcaInterAgentDispatchMode = 'dispatched' | 'queued' | 'steered';

export type OrcaSteerFallbackReason = 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

export type DispatchOrcaInterAgentMessageResult =
  | {
      ok: true;
      mode: OrcaInterAgentDispatchMode;
      agentKind?: EngineKind;
      clientId: string;
      dispatchOutcome: CollabDispatchSuccessOutcome | CollabDispatchQueuedOutcome;
      targetTitle?: string | null;
      targetLastUserSendAt?: string | null;
      steerFallbackReason?: OrcaSteerFallbackReason;
      steerNotInserted?: true;
    }
  | {
      ok: false;
      clientId?: string;
      reportRejected?: true;
      steerFallbackReason?: OrcaSteerFallbackReason;
      targetTitle?: string | null;
      targetLastUserSendAt?: string | null;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

export type OrcaInterAgentMessageSource = 'lead' | 'worker';

export interface DispatchOrcaInterAgentMessageParams {
  targetSessionId: string;
  rawContent: string;
  source: OrcaInterAgentMessageSource;
  senderLabel: string;
  senderSessionId?: string;
  workerId?: string;
  reportClientId?: string;
  initialTaskClientId?: string;
  senderMessageClientId?: string;
  queueNoticeIfCurrent?: () => boolean;
  autoBridge?: true;
  followUpEvent?: { agentText: string; preserveTools?: true };
  verifyQueueNotice?: () => Promise<boolean>;
  hostContinuation?: (item: AgentInputQueuedMessage) => boolean | Promise<boolean>;
  delivery?: 'queue' | 'steer';
  peerDelivery?: true;
  peerDeliveryMeta?: Omit<
    OrcaPeerDelivery,
    | 'peerRole'
    | 'steerState'
    | 'deliveryState'
    | 'reclaimedUnconsumedSteer'
    | 'reclaimedSteerUuid'
    | 'steerMessageUuid'
    | 'steerSessionInstanceId'
    | 'steerTurnGeneration'
  >;
  silent?: boolean;
  imagePaths?: string[];
  reportSummary?: string;
  reportOutcome?: OrcaReportOutcome;
  onReserved?: () => void;
  beforeReserve?: () => Promise<void>;
  onAccepted?: () => void | Promise<void>;
  onAcceptedRollback?: () => void | Promise<void>;
  onAcceptedCommit?: () => void | Promise<void>;
  meta: {
    source: string;
    context: string;
  };
}

interface PersistedUserMessageSession {
  id: string;
  agentKind?: EngineKind;
  isTurnRunning?: () => boolean;
  getTurnGeneration?: () => number;
  hasPendingSoftRetirement?: () => boolean;
  hasStartedClosing?: () => boolean;
  closeAfterCurrentTurn?: (opts?: { soft?: boolean }) => Promise<'closed' | 'deferred'>;
  capabilities?: { sameTurnSteer: { supported: boolean } };
  remoteHostId?: string | null;
  send: (
    message: UserMessage,
    opts?: SessionSendOptions,
  ) => Promise<SessionSendResult>;
}

export interface OrcaInterAgentSessionRowSnapshot {
  title: string | null;
  status: string | null;
  userSendAt: string | number | Date | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export type OrcaInterAgentSendToSessionInternalResult =
  | {
      ok: true;
      targetSessionId: string;
      agentKind: EngineKind;
      wakeKind: 'resumed' | 'already-active' | 'created' | 'queued' | 'provisioning' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      worktreePath?: string | null;
    }
  | {
      ok: false;
      errorCode:
        | 'INVALID_ARGS'
        | 'NOT_FOUND'
        | 'ARCHIVED'
        | 'DELETED'
        | 'BUSY'
        | 'AGENT_NOT_READY'
        | 'HOST_NOT_READY'
        | 'UNSUPPORTED_CAPABILITY'
        | 'BUDGET_MODEL_REQUIRES_API_MODE'
        | 'PROVIDER_ROUTE_UNAVAILABLE'
        | 'MODEL_CATALOG_UNCONFIRMED'
        | 'LEAD_NOT_SUPPORTED'
        | 'WORKTREE_UNAVAILABLE'
        | 'DELIVERY_UNKNOWN'
        | 'PERMISSION_DENIED'
        | 'REQUEST_CANCELLED'
        | 'INTERNAL';
      message: string;
    };

export interface OrcaInterAgentSendToSessionInternalParams {
  autoReviewUserText: { kind: 'delegated-continuation' };
  targetSessionId: string;
  message: string;
  persistedContent: string;
  clientId: string;
  onAccepted?: () => void | Promise<void>;
  onAcceptedRollback?: () => void | Promise<void>;
  onAcceptedCommit?: () => void | Promise<void>;
  origin?: AgentInputQueuedMessage['origin'];
  orcaPeerDelivery?: OrcaPeerDelivery;
  userMessage?: UserMessage;
}

export interface OrcaInterAgentImageAttachment {
  path: string;
  name: string;
  ext: string;
  size: number;
  mimeType: string;
}

export interface OrcaInterAgentDispatcherLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

export interface OrcaInterAgentDispatcherDeps<TSessionMeta> {
  planOrcaRosterNote: PlanOrcaRosterNote;
  prepareRestoredReportAcceptance?: (sessionId: string) => {
    accepted: () => void | Promise<void>;
    rollback: () => void | Promise<void>;
  } | undefined;
  onDirectInputDispatched?: (sessionId: string, interruptedAckAt: number) => void | Promise<void>;
  onDirectSendSettled?: (sessionId: string) => void;
  readAutoReviewHistory?: (sessionId: string) => Promise<AutoReviewHistory>;
  createId: () => string;
  getSessionMeta: (sessionId: string) => Promise<TSessionMeta | null>;
  directWorkerRecovery?: {
    getInputAbortSignal(sessionId: string): AbortSignal;
    tagDirectWorkerCreateOpts?(sessionId: string, createOpts: AgentInputCreateOpts): Promise<void>;
    rememberDirectWorkerInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal): () => void;
    rememberDirectLeadReport?(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal): DirectInputRecoveryReceipt;
  };
  getSessionRowSnapshot: (sessionId: string) => Promise<OrcaInterAgentSessionRowSnapshot | null>;
  getLiveSession: (sessionId: string) => PersistedUserMessageSession | null | undefined;
  needsOrcaRuntimeRefresh?(sessionId: string): boolean;
  hasPendingSameAgentSelection?: (sessionId: string) => boolean;
  hasSavedModelChoice?: (sessionId: string) => Promise<boolean>;
  applyPendingAgentSwitch?: (sessionId: string) => Promise<void>;
  hasPendingAgentSwitch?: (sessionId: string) => boolean;
  hasLiveModelGroupRoute?: (sessionId: string) => Promise<boolean>;
  prepareLiveModelGroupRoute?: (sessionId: string, hasImages: boolean) => Promise<unknown>;
  peekPendingHandoff?: (sessionId: string) => Promise<string | null>;
  consumePendingHandoff?: (sessionId: string) => void;
  steerControlInput?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    expectedTurn: { session: object; turnGeneration: number },
  ) => Promise<ControlSteerOutcome>;
  steerControlInputWithOutcome?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    expectedTurn: { session: object; turnGeneration: number },
  ) => Promise<ControlSteerDetailOutcome>;
  checkPeerDeliveryReceipt?: (sessionId: string, clientId: string) => Promise<PeerDeliveryReceiptState>;
  isOrcaPeerCollabEnabled?: () => boolean;
  shouldDeferRemoteAutoBridge?: (route: OrcaInterAgentSessionRowSnapshot) => boolean;
  shouldQueueNewTurn: (sessionId: string, orcaReport?: boolean) => boolean;
  hasSendToSessionLock: (sessionId: string) => boolean;
  withSendToSessionLock?: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>;
  prepareUnhealthySession?: (sessionId: string) => Promise<boolean | void>;
  recycleProjectResourceRuntime?: (sessionId: string) => Promise<boolean>;
  hydrateOrcaSessionIfNeeded?: (sessionId: string, meta: TSessionMeta) => Promise<void>;
  validateImageAttachments?: (
    paths: string[],
  ) => Promise<{ ok: true; images: OrcaInterAgentImageAttachment[] } | { ok: false; message: string }>;
  buildCreateOptsForQueuedSession: (
    sessionId: string,
    meta: TSessionMeta,
    inheritTargetPlanMode?: boolean,
  ) => Promise<AgentInputCreateOpts>;
  enqueueQueuedMessage: (sessionId: string, item: AgentInputQueuedMessage, onQueueOwned?: () => void, isNoticeCurrent?: () => boolean, verifyNotice?: () => Promise<boolean>) => void | Promise<void>;
  reserveNextQueuedMessage: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    onReserved?: () => void,
    beforeReserve?: () => Promise<void>,
  ) => Promise<boolean>;
  useHostSendTransaction?: boolean;
  sendToSessionInternal: (
    params: OrcaInterAgentSendToSessionInternalParams,
  ) => Promise<OrcaInterAgentSendToSessionInternalResult>;
  createDbMessage: (
    sessionId: string,
    message: {
      clientId: string;
      role: 'user';
      content: string;
      agentMeta?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
  beginDirectTurnChangeSet: (sessionId: string, clientId: string) => Promise<void>;
  abortDirectTurnChangeSet: (sessionId: string) => void;
  resolveWorkerSenderLabel: (workerId: string, fallback: string) => Promise<string>;
  resolveWorkerSessionLink?: (
    workerId: string,
  ) => Promise<{ leadSessionId: string; workerSessionId: string } | null>;
  resolveSenderMessageClientId?: (
    senderSessionId: string,
    explicitClientId?: string,
  ) => Promise<string | undefined>;
  isSessionRunningError: (err: unknown) => boolean;
  log?: OrcaInterAgentDispatcherLogger;
}

export interface OrcaInterAgentDispatcher {
  dispatchOrEnqueueOrcaInterAgentMessage: (
    params: DispatchOrcaInterAgentMessageParams,
  ) => Promise<DispatchOrcaInterAgentMessageResult>;
  reserveNextOrcaInterAgentMessage: (
    params: DispatchOrcaInterAgentMessageParams,
  ) => Promise<DispatchOrcaInterAgentMessageResult>;
  registerQueuedOrcaInterAgentAcceptedCallback: (
    clientId: string,
    accepted: (context?: QueuedAcceptedCallbackContext) => void | Promise<void>,
    rollback?: (reason?: 'cancelled-before-dispatch') => void | Promise<void>,
    commit?: () => void | Promise<void>,
  ) => void;
  runQueuedOrcaInterAgentAcceptedCallback: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    restoredFromSnapshot?: boolean,
    recoverySourceClientId?: string,
  ) => Promise<void> | undefined;
  rollbackQueuedOrcaInterAgentAcceptedCallback: (
    sessionId: string,
    clientId: string | undefined,
    retain?: boolean,
  ) => Promise<void>;
  settleQueuedOrcaInterAgentAcceptedCallback: (
    sessionId: string,
    sendOpts: AgentInputSendOpts,
    result: AgentInputSendResult,
  ) => Promise<void>;
  discardQueuedOrcaInterAgentAcceptedCallback: (clientId: string) => void;
}

export function createOrcaInterAgentDispatcher<TSessionMeta>(
  deps: OrcaInterAgentDispatcherDeps<TSessionMeta>,
): OrcaInterAgentDispatcher {
  const log = deps.log ?? defaultLog;
  const queuedAccepted = createQueuedAcceptedCallbacks(log);
  const registerQueuedOrcaInterAgentAcceptedCallback = queuedAccepted.register;
  const rollbackQueuedOrcaInterAgentAcceptedCallback = queuedAccepted.rollback;
  const settleQueuedOrcaInterAgentAcceptedCallback = queuedAccepted.settle;
  const discardQueuedOrcaInterAgentAcceptedCallback = queuedAccepted.discard;

  const runQueuedOrcaInterAgentAcceptedCallback = (
    sessionId: string,
    item: AgentInputQueuedMessage,
    restoredFromSnapshot?: boolean,
    recoverySourceClientId?: string,
  ): Promise<void> | undefined => {
    if (!queuedAccepted.has(item.clientId) && restoredFromSnapshot
      && item.origin?.kind === 'orca' && item.orcaReportDelivery) {
      const restored = deps.prepareRestoredReportAcceptance?.(sessionId);
      if (restored) {
        queuedAccepted.register(item.clientId, restored.accepted, restored.rollback);
      }
    }
    return queuedAccepted.run(sessionId, item, recoverySourceClientId);
  };

  const dispatchOrEnqueueOrcaInterAgentMessage = async (
    params: DispatchOrcaInterAgentMessageParams,
    deliveryAttempt: { started: boolean },
  ): Promise<DispatchOrcaInterAgentMessageResult> => {
    const [meta, dbRow] = await Promise.all([
      deps.getSessionMeta(params.targetSessionId).catch(() => null),
      deps.getSessionRowSnapshot(params.targetSessionId),
    ]);
    if (!meta || !dbRow) {
      return {
        ok: false,
        reportRejected: true,
        dispatchOutcome: {
          ...createHostSendFailure('SEND_FAILED', `session ${params.targetSessionId} not found`),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }
    if (dbRow.status === 'archived' || dbRow.status === 'deleted') {
      return {
        ok: false,
        reportRejected: true,
        dispatchOutcome: {
          ...createHostSendFailure('SEND_FAILED', `session ${params.targetSessionId} is ${dbRow.status}`),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }

    const clientId = params.initialTaskClientId ?? params.reportClientId ?? deps.createId();
    let workerRolePromise: Promise<string | undefined> | undefined;
    const resolveRole = (): Promise<string | undefined> =>
      (workerRolePromise ??= resolveOrcaWorkerRole(deps, params));
    const reportSummary = normalizeOrcaReportSummary(params.reportSummary);
    const reportOutcome = normalizeOrcaReportOutcome(params.reportOutcome);
    const peerDeliveryPayload = (): OrcaPeerDelivery => ({
      ...(params.peerDeliveryMeta ?? {}),
      peerRole: 'peer',
    });
    const buildAgentMessageText = async (): Promise<string> => params.followUpEvent
      ? params.followUpEvent.agentText
      : params.hostContinuation
        ? params.rawContent
        : params.peerDelivery === true
          ? formatOrcaPeerAgentText({
              clientId,
              senderLabel: (await resolveRole()) ?? params.senderLabel,
              rawContent: params.rawContent,
              workerId: params.workerId,
              peer: peerDeliveryPayload(),
            })
          : formatOrcaAgentText({
              source: params.source,
              rawContent: params.rawContent,
              reportId: clientId,
              workerId: params.workerId,
              workerRole: await resolveRole(),
              summary: reportSummary,
              outcome: reportOutcome,
            });
    const persistedContent = params.hostContinuation
      ? params.rawContent
      : formatOrcaCommunicationMessage(params.source, params.rawContent);
    let imageFiles: AgentInputSerializedFile[] = [];
    if (params.imagePaths?.length) {
      if (dbRow.remoteHostId) {
        return {
          ok: false,
          dispatchOutcome: {
            ...createHostSendFailure(
              'SEND_FAILED',
              'image attachments are only supported for local sessions; SSH remote targets are not supported',
            ),
            source: params.meta.source,
            context: params.meta.context,
          },
        };
      }
      if (!deps.validateImageAttachments) {
        return {
          ok: false,
          dispatchOutcome: {
            ...createHostSendFailure('SEND_FAILED', 'image attachments are not supported by this host'),
            source: params.meta.source,
            context: params.meta.context,
          },
        };
      }
      const validated = await deps.validateImageAttachments(params.imagePaths);
      if (!validated.ok) {
        return {
          ok: false,
          dispatchOutcome: {
            ...createHostSendFailure('SEND_FAILED', validated.message),
            source: params.meta.source,
            context: params.meta.context,
          },
        };
      }
      imageFiles = validated.images.map((image) => ({
        id: deps.createId(),
        name: image.name,
        path: image.path,
        ext: image.ext,
        size: image.size,
        category: 'image',
        mimeType: image.mimeType,
        pathOrigin: 'desktop-host',
      }));
    }
    const agentMessageTextWithImages = async (): Promise<UserMessage> => {
      const text = await buildAgentMessageText();
      if (imageFiles.length === 0) return { type: 'user', content: text };
      return {
        type: 'user',
        content: [
          { type: 'text', text },
          ...imageFiles.map((file) => ({
            type: 'image' as const,
            path: file.path,
            mimeType: file.mimeType,
            pathOrigin: 'desktop-host' as const,
          })),
        ],
      };
    };
    let revokeDirectReceipt: DirectInputRecoveryReceipt | undefined;
    let acceptedDidRun = false;
    const runAccepted = async (liveDirect = false): Promise<void> => {
      acceptedDidRun = true;
      const toWorker = params.source === 'lead' || params.peerDelivery === true;
      const recovery = toWorker || (liveDirect && deps.directWorkerRecovery?.rememberDirectLeadReport)
        ? deps.directWorkerRecovery : undefined;
      const runtime = recovery && deps.getLiveSession(params.targetSessionId);
      const generation = runtime?.getTurnGeneration?.();
      const signal = recovery?.getInputAbortSignal(params.targetSessionId);
      await params.onAccepted?.();
      if (recovery && runtime && generation !== undefined && signal && !signal.aborted) {
        const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta);
        const [agentMessageText, origin] = await Promise.all([
          buildAgentMessageText(),
          resolveOrigin(),
          toWorker ? recovery.tagDirectWorkerCreateOpts?.(params.targetSessionId, createOpts).catch(() => {}) : undefined,
        ]);
        if (signal.aborted || deps.getLiveSession(params.targetSessionId) !== runtime
          || runtime.getTurnGeneration?.() !== generation) return;
        const item = buildQueuedOrcaInterAgentMessage({
          clientId, agentMessageText, persistedContent,
          origin, createOpts, files: imageFiles,
        });
        if (params.peerDelivery === true) {
          item.orcaPeerDelivery = peerDeliveryPayload();
        }
        revokeDirectReceipt = toWorker
          ? recovery.rememberDirectWorkerInput(runtime, generation, item, signal)
          : recovery.rememberDirectLeadReport?.(runtime, generation, item, signal);
      }
    };
    const rollbackAcceptedForRequeue = async (): Promise<void> => {
      revokeDirectReceipt?.();
      if (!acceptedDidRun) return;
      await runAcceptedRollback(
        params.onAcceptedRollback,
        params.targetSessionId,
        clientId,
        log,
      );
      acceptedDidRun = false;
    };
    const failureResult = async (dispatchOutcome: CollabDispatchFailureOutcome, reportRejected = false): Promise<DispatchOrcaInterAgentMessageResult> => {
      revokeDirectReceipt?.();
      if (acceptedDidRun) {
        await runAcceptedRollback(params.onAcceptedRollback, params.targetSessionId, clientId, log);
      }
      return { ok: false, dispatchOutcome, ...(reportRejected ? { reportRejected: true as const } : {}) };
    };
    const dispatchReceipt = {
      targetTitle: dbRow.title,
      targetLastUserSendAt: dbRow.userSendAt !== null
        ? new Date(dbRow.userSendAt).toISOString()
        : null,
    };
    const resolveSenderLabel = async (): Promise<string> =>
      params.followUpEvent ? params.senderLabel : (await resolveRole()) ?? params.senderLabel;
    const resolveOrigin = async (): Promise<NonNullable<AgentInputQueuedMessage['origin']>> => {
      const [senderLabel, senderSessionId] = await Promise.all([
        resolveSenderLabel(),
        resolveOrcaSenderSessionId(deps, params),
      ]);
      const senderMessageClientId = senderSessionId
        ? await resolveOrcaSenderMessageClientId(deps, senderSessionId, params.senderMessageClientId)
        : undefined;
      return {
        kind: 'orca',
        senderLabel,
        displayText: params.rawContent,
        ...(senderSessionId ? { senderSessionId } : {}),
        ...(senderMessageClientId ? { senderMessageClientId } : {}),
        ...(params.autoBridge ? { autoBridge: true } : {}),
        ...(params.followUpEvent ? { followUpEvent: true } : {}),
        ...(params.source === 'worker' && reportSummary ? { reportSummary } : {}),
        ...(params.source === 'worker' && reportOutcome ? { reportOutcome } : {}),
      };
    };
    const isPeerCollabActiveNow = (): boolean =>
      params.peerDelivery !== true || (deps.isOrcaPeerCollabEnabled ?? isOrcaPeerCollabEnabled)();
    const peerDisabledFailure = (): Promise<DispatchOrcaInterAgentMessageResult> =>
      failureResult({
        ...createHostSendFailure('SEND_FAILED', 'Orca peer collaboration is disabled'),
        source: params.meta.source,
        context: params.meta.context,
      }, true);
    if (!isPeerCollabActiveNow()) {
      return peerDisabledFailure();
    }
    const peerCollabActive = params.peerDelivery === true;
    const peerUncertainResult = (): DispatchOrcaInterAgentMessageResult => ({
      ok: false,
      clientId,
      steerFallbackReason: 'STEER_UNCERTAIN',
      dispatchOutcome: {
        kind: 'host-send',
        accepted: false,
        code: 'DELIVERY_UNKNOWN',
        message: 'Peer steer delivery outcome is unknown; parked for reconciliation.',
        source: params.meta.source,
        context: params.meta.context,
      },
      ...dispatchReceipt,
    });
    const checkPeerAdmissionReceipt = async (): Promise<DispatchOrcaInterAgentMessageResult | null> => {
      if (!peerCollabActive || !deps.checkPeerDeliveryReceipt) return null;
      const receiptState = await deps.checkPeerDeliveryReceipt(params.targetSessionId, clientId);
      if (receiptState === 'uncertain') {
        return peerUncertainResult();
      }
      if (receiptState === 'accepted') {
        return {
          ok: true,
          mode: 'dispatched',
          clientId,
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.meta.source,
            dispatched: true,
          },
          ...dispatchReceipt,
        };
      }
      if (receiptState === 'merged' || receiptState === 'removed' || receiptState === 'read-error') {
        return failureResult({
          ...createHostSendFailure(
            'SEND_FAILED',
            receiptState === 'merged'
              ? 'Peer message was already merged into another queued message'
              : receiptState === 'removed'
                ? 'Peer message was already removed'
                : 'Peer delivery receipt check unavailable',
          ),
          source: params.meta.source,
          context: params.meta.context,
        }, receiptState !== 'read-error');
      }
      return null;
    };
    const initialPeerReceipt = await checkPeerAdmissionReceipt();
    if (initialPeerReceipt) return initialPeerReceipt;
    let steerFallbackReason: OrcaSteerFallbackReason | undefined;
    let steerFallbackNotInserted = false;
    const queuedSteerFallback = (): { steerFallbackReason?: OrcaSteerFallbackReason; steerNotInserted?: true } =>
      params.delivery === 'steer'
        ? {
            steerFallbackReason: steerFallbackReason ?? 'INPUT_BOUNDARY_BUSY',
            ...(steerFallbackNotInserted ? { steerNotInserted: true as const } : {}),
          }
        : {};
    const enqueueQueuedMessage = async (logEvent: string): Promise<DispatchOrcaInterAgentMessageResult> => {
      const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta, !!params.hostContinuation);
      const queued = buildQueuedOrcaInterAgentMessage({
        clientId,
        agentMessageText: await buildAgentMessageText(),
        persistedContent,
        origin: await resolveOrigin(),
        createOpts: params.autoBridge === true && dbRow.agentDeviceId
          ? { ...createOpts, agentDeviceId: dbRow.agentDeviceId } : createOpts,
        ...(imageFiles.length ? { files: imageFiles } : {}),
        ...(params.silent === true ? { silent: true } : {}),
      });
      if (params.followUpEvent) {
        queued.durableDelivery = true;
        if (params.followUpEvent.preserveTools !== true) {
          queued.toolsDisabled = true;
        }
      } else if (peerCollabActive) {
        queued.orcaPeerDelivery = peerDeliveryPayload();
      } else if (params.source === 'worker' && params.workerId) {
        queued.orcaReportDelivery = { workerId: params.workerId };
        queued.durableDelivery = true;
      }
      if (!isPeerCollabActiveNow()) return peerDisabledFailure();
      const preEnqueueReceipt = await checkPeerAdmissionReceipt();
      if (preEnqueueReceipt) return preEnqueueReceipt;
      const releaseAccepted = params.onAccepted && !queuedAccepted.has(clientId)
        ? queuedAccepted.registerOwned(clientId, params.onAccepted, params.onAcceptedRollback, params.onAcceptedCommit)
        : undefined;
      let queueOwnsAccepted = false;
      try {
        deliveryAttempt.started = true;
        const onQueueOwned = () => { queueOwnsAccepted = true; };
        if (params.hostContinuation) {
          if (!await params.hostContinuation(queued)) throw new Error('Startup continuation was superseded');
          onQueueOwned();
        } else if (params.verifyQueueNotice) {
          await deps.enqueueQueuedMessage(params.targetSessionId, queued, onQueueOwned, params.queueNoticeIfCurrent, params.verifyQueueNotice);
        } else if (params.queueNoticeIfCurrent) {
          await deps.enqueueQueuedMessage(params.targetSessionId, queued, onQueueOwned, params.queueNoticeIfCurrent);
        } else {
          await deps.enqueueQueuedMessage(params.targetSessionId, queued, onQueueOwned);
        }
      } catch (error) {
        if (!queueOwnsAccepted) releaseAccepted?.();
        if (
          peerCollabActive &&
          error instanceof Error &&
          error.message === 'Peer steer delivery outcome is unknown; parked for reconciliation.'
        ) {
          return peerUncertainResult();
        }
        if (
          peerCollabActive &&
          error instanceof Error &&
          (error.message === 'Peer message was already removed'
            || error.message === 'Peer message was already merged into another queued message'
            || error.message === 'Peer delivery receipt check unavailable'
            || error.message === 'Durable input was cancelled')
        ) {
          return failureResult({
            ...createHostSendFailure('SEND_FAILED', error.message),
            source: params.meta.source,
            context: params.meta.context,
          }, error.message !== 'Peer delivery receipt check unavailable');
        }
        throw error;
      }
      log.info(logEvent, {
        targetSessionId: params.targetSessionId,
        clientId,
        source: params.source,
        senderLabel: params.senderLabel,
        context: params.meta.context,
      });
      return {
        ok: true,
        mode: 'queued',
        clientId,
        dispatchOutcome: makeQueuedDispatchOutcome(params.meta.source),
        ...queuedSteerFallback(),
        ...dispatchReceipt,
      };
    };

    if (params.hostContinuation) return enqueueQueuedMessage('orca startup continuation queued');
    if (params.queueNoticeIfCurrent) return enqueueQueuedMessage('orca blocked input notice queued');

    const deferAutoBridge = () => params.autoBridge === true && deps.shouldDeferRemoteAutoBridge?.(dbRow) === true;
    if (deferAutoBridge()) return enqueueQueuedMessage('orca automatic report queued until wake');
    const liveTurn = deps.getLiveSession(params.targetSessionId);
    if (params.delivery === 'steer' && liveTurn?.isTurnRunning?.() === true) {
      if (params.silent === true) {
        steerFallbackReason = 'STEER_UNSUPPORTED';
        return enqueueQueuedMessage('silent orca input queued for its own turn');
      }
      if (params.source === 'worker' && deps.needsOrcaRuntimeRefresh?.(params.targetSessionId)) {
        return enqueueQueuedMessage('orca report queued until role runtime is ready');
      }
      if (
        (!deps.steerControlInputWithOutcome && !deps.steerControlInput) || !liveTurn.capabilities?.sameTurnSteer.supported ||
        !liveTurn.getTurnGeneration || liveTurn.remoteHostId
      ) {
        steerFallbackReason = 'STEER_UNSUPPORTED';
      } else if (!deps.hasSendToSessionLock(params.targetSessionId)) {
        const expectedTurn = { session: liveTurn, turnGeneration: liveTurn.getTurnGeneration() };
        const trySteer = async (): Promise<DispatchOrcaInterAgentMessageResult | null> => {
          const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta);
          const item = buildQueuedOrcaInterAgentMessage({
            clientId,
            agentMessageText: await buildAgentMessageText(),
            persistedContent,
            origin: await resolveOrigin(),
            createOpts,
            ...(imageFiles.length ? { files: imageFiles } : {}),
          });
          if (peerCollabActive) {
            item.orcaPeerDelivery = peerDeliveryPayload();
          } else if (params.source === 'worker' && params.workerId) {
            item.orcaReportDelivery = { workerId: params.workerId };
            item.durableDelivery = true;
          }
          if (!isPeerCollabActiveNow()) return peerDisabledFailure();
          const preSteerReceipt = await checkPeerAdmissionReceipt();
          if (preSteerReceipt) return preSteerReceipt;
          if (
            deps.getLiveSession(params.targetSessionId) !== liveTurn ||
            !liveTurn.isTurnRunning?.() ||
            liveTurn.getTurnGeneration?.() !== expectedTurn.turnGeneration ||
            (params.source === 'worker' && deps.needsOrcaRuntimeRefresh?.(params.targetSessionId))
          ) return null;
          deliveryAttempt.started = true;
          if (peerCollabActive && deps.steerControlInputWithOutcome) {
            const detail = await deps.steerControlInputWithOutcome(params.targetSessionId, item, expectedTurn);
            if (detail.kind === 'steered') {
              return { ok: true, mode: 'steered', clientId,
                ...(liveTurn.agentKind ? { agentKind: liveTurn.agentKind } : {}),
                dispatchOutcome: { kind: 'session-dispatch', source: params.meta.source, dispatched: true },
                ...dispatchReceipt };
            }
            if (detail.kind === 'rejected' || detail.kind === 'gone') {
              return failureResult({
                ...createHostSendFailure(
                  'SEND_FAILED',
                  detail.kind === 'rejected' ? detail.message : 'Orca message was rejected before delivery',
                ),
                source: params.meta.source, context: params.meta.context,
              }, true);
            }
            if (detail.kind === 'uncertain') {
              if (detail.isolated) return peerUncertainResult();
              if (params.onAccepted) registerQueuedOrcaInterAgentAcceptedCallback(
                clientId, params.onAccepted, params.onAcceptedRollback, params.onAcceptedCommit,
              );
              return { ok: true, mode: 'queued', clientId,
                dispatchOutcome: makeQueuedDispatchOutcome(params.meta.source),
                steerFallbackReason: 'STEER_UNCERTAIN', ...dispatchReceipt };
            }
            if (detail.reason === 'STEER_UNSUPPORTED') steerFallbackReason = 'STEER_UNSUPPORTED';
            else if (detail.reason === 'STEER_NOT_INSERTED') {
              steerFallbackReason = 'INPUT_BOUNDARY_BUSY';
              steerFallbackNotInserted = true;
            } else if (detail.reason === 'INPUT_BOUNDARY_BUSY') {
              steerFallbackReason = 'INPUT_BOUNDARY_BUSY';
            }
            deliveryAttempt.started = false;
            return null;
          }
          const outcome = await deps.steerControlInput!(params.targetSessionId, item, expectedTurn);
          if (outcome === 'steered') {
            return { ok: true, mode: 'steered', clientId,
              ...(liveTurn.agentKind ? { agentKind: liveTurn.agentKind } : {}),
              dispatchOutcome: { kind: 'session-dispatch', source: params.meta.source, dispatched: true },
              ...dispatchReceipt };
          }
          if (outcome === 'rejected') {
            return failureResult({
              ...createHostSendFailure('SEND_FAILED', 'Orca message was blocked by input screening'),
              source: params.meta.source, context: params.meta.context,
            }, true);
          }
          if (outcome === 'queued') {
            if (peerCollabActive) return peerUncertainResult();
            if (params.onAccepted) registerQueuedOrcaInterAgentAcceptedCallback(
              clientId, params.onAccepted, params.onAcceptedRollback, params.onAcceptedCommit,
            );
            return { ok: true, mode: 'queued', clientId,
              dispatchOutcome: makeQueuedDispatchOutcome(params.meta.source),
              steerFallbackReason: 'STEER_UNCERTAIN', ...dispatchReceipt };
          }
          deliveryAttempt.started = false;
          return null;
        };
        try {
          const steered = deps.withSendToSessionLock
            ? await deps.withSendToSessionLock(params.targetSessionId, trySteer)
            : await trySteer();
          if (steered) return steered;
        } catch (err) {
          return failureResult({
            ...createHostSendFailure('SEND_FAILED', err instanceof Error ? err.message : String(err)),
            source: params.meta.source, context: params.meta.context,
          });
        }
      }
    }

    const shouldQueue = params.silent === true
      || (params.source === 'worker' && !deps.getLiveSession(params.targetSessionId))
      || deps.shouldQueueNewTurn(params.targetSessionId, params.source === 'worker')
      || deps.hasSendToSessionLock(params.targetSessionId)
      || deps.getLiveSession(params.targetSessionId)?.isTurnRunning?.() === true;
    if (shouldQueue) return enqueueQueuedMessage('orca inter-agent message queued');
    const sharedClaude = !dbRow.remoteHostId && isProviderShareAgentDeviceId(dbRow.agentDeviceId)
      && liveTurn?.agentKind === 'claude-code';
    if (sharedClaude) return enqueueQueuedMessage('orca shared Claude input queued');

    try {
      const sendToInternal = async (): Promise<DispatchOrcaInterAgentMessageResult> => {
        const message = await buildAgentMessageText();
        const origin = await resolveOrigin();
        const userMessage = deps.useHostSendTransaction ? await agentMessageTextWithImages() : undefined;
        if (!isPeerCollabActiveNow()) return peerDisabledFailure();
        const preSendReceipt = await checkPeerAdmissionReceipt();
        if (preSendReceipt) return preSendReceipt;
        if (deferAutoBridge()) return enqueueQueuedMessage('orca automatic report queued until wake');
        deliveryAttempt.started = true;
        const result = await deps.sendToSessionInternal({
          autoReviewUserText: { kind: 'delegated-continuation' },
          targetSessionId: params.targetSessionId,
          message,
          persistedContent,
          clientId,
          onAccepted: runAccepted,
          onAcceptedRollback: params.onAcceptedRollback,
          onAcceptedCommit: params.onAcceptedCommit,
          origin,
          ...(params.peerDelivery === true ? { orcaPeerDelivery: peerDeliveryPayload() } : {}),
          ...(userMessage !== undefined ? { userMessage } : {}),
        });
        if (result.ok) {
          if (result.wakeKind === 'queued') {
            await rollbackAcceptedForRequeue();
          }
          if (result.wakeKind !== 'queued' && acceptedDidRun) {
            await runAcceptedCallback(
              params.onAcceptedCommit,
              params.targetSessionId,
              clientId,
              log,
            );
          }
          return {
            ok: true,
            mode: result.wakeKind === 'queued' ? 'queued' : 'dispatched',
            ...(result.wakeKind !== 'queued' ? { agentKind: result.agentKind } : {}),
            clientId,
            dispatchOutcome: result.wakeKind === 'queued'
              ? makeQueuedDispatchOutcome(params.meta.source)
              : {
                  kind: 'session-dispatch',
                  source: params.meta.source,
                  dispatched: true,
                },
            ...(result.wakeKind === 'queued' ? queuedSteerFallback() : {}),
            targetTitle: result.targetTitle,
            targetLastUserSendAt: result.targetLastUserSendAt,
          };
        }
        if (deps.useHostSendTransaction && result.errorCode === 'BUSY') {
          return enqueueQueuedMessage('orca inter-agent message queued after SESSION_RUNNING race');
        }
        if (result.errorCode === 'DELIVERY_UNKNOWN') {
          if (acceptedDidRun) await runAcceptedCallback(params.onAcceptedCommit, params.targetSessionId, clientId, log);
          return { ok: false, dispatchOutcome: {
            kind: 'host-send', accepted: false, code: 'DELIVERY_UNKNOWN', message: result.message,
            source: params.meta.source, context: params.meta.context,
          } };
        }
        return failureResult({
          ...createHostSendFailure(result.errorCode === 'BUSY' ? 'SESSION_RUNNING' : 'SEND_FAILED', result.message),
          source: params.meta.source,
          context: params.meta.context,
        });
      };
      const dispatchLive = async (): Promise<DispatchOrcaInterAgentMessageResult | null> => {
        if (deferAutoBridge() || (params.source === 'worker' && deps.shouldQueueNewTurn(params.targetSessionId, true))) {
          return enqueueQueuedMessage('orca report queued after input boundary changed');
        }
        if ((params.source === 'lead' && deps.hasPendingSameAgentSelection?.(params.targetSessionId))
          || await deps.hasSavedModelChoice?.(params.targetSessionId)) {
          return enqueueQueuedMessage('orca input queued for pending model selection');
        }
        if (params.reportClientId) {
          if ((deps.applyPendingAgentSwitch && !deps.hasPendingAgentSwitch)
            || deps.hasPendingAgentSwitch?.(params.targetSessionId)) {
            return enqueueQueuedMessage('orca report queued before route recovery');
          }
        } else {
          await deps.applyPendingAgentSwitch?.(params.targetSessionId);
        }
        if (deps.hasPendingAgentSwitch?.(params.targetSessionId)) {
          throw new Error('Agent switch is still pending; retry the send after recovery');
        }
        const beforeRouting = deps.getLiveSession(params.targetSessionId);
        if (beforeRouting?.isTurnRunning?.()) {
          return enqueueQueuedMessage('orca input queued before model group routing');
        }
        if (beforeRouting && params.reportClientId) {
          if ((deps.prepareLiveModelGroupRoute && !deps.hasLiveModelGroupRoute)
            || await deps.hasLiveModelGroupRoute?.(params.targetSessionId)) {
            return enqueueQueuedMessage('orca report queued before model group routing');
          }
        } else if (beforeRouting && deps.prepareLiveModelGroupRoute) {
          await deps.prepareLiveModelGroupRoute(params.targetSessionId, imageFiles.length > 0);
          if (deps.hasPendingAgentSwitch?.(params.targetSessionId)) {
            return enqueueQueuedMessage('orca input queued for model group switch');
          }
        }
        await deps.prepareUnhealthySession?.(params.targetSessionId);
        const targetAgentKind = deps.getLiveSession(params.targetSessionId)?.agentKind;
        try {
          await deps.hydrateOrcaSessionIfNeeded?.(params.targetSessionId, meta);
        } catch (err) {
          if (targetAgentKind === 'acp') throw err;
          log.warn('orca inter-agent hydrate before direct send failed', {
            targetSessionId: params.targetSessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        const live = deps.getLiveSession(params.targetSessionId);
        if (!live) return null;
        if (await deps.recycleProjectResourceRuntime?.(params.targetSessionId) === true) {
          return null;
        }
        await whenUserPromptInvalidationSettled();
        if (live.hasStartedClosing?.()) return null;
        if (
          live.hasPendingSoftRetirement?.()
          && (await live.closeAfterCurrentTurn?.({ soft: true })) === 'closed'
        ) {
          log.info('orca inter-agent: startup prompt retired before direct send, deferring to lazy rebuild', {
            targetSessionId: params.targetSessionId,
          });
          return null;
        }
        const origin = await resolveOrigin();
        const agentMessage = await agentMessageTextWithImages();
        if (!isPeerCollabActiveNow()) return peerDisabledFailure();
        const preLiveReceipt = await checkPeerAdmissionReceipt();
        if (preLiveReceipt) return preLiveReceipt;
        if (params.source === 'worker' && deps.shouldQueueNewTurn(params.targetSessionId, true)) {
          return enqueueQueuedMessage('orca report queued after preparation');
        }
        const result = await sendPersistedUserMessageToSession(deps, {
          session: live,
          includeRosterNote: params.source === 'worker',
          dbContent: persistedContent,
          agentMessage,
          clientId,
          source: params.meta.source,
          context: params.meta.context,
          origin,
          shouldDefer: params.source === 'worker'
            ? () => deferAutoBridge() || deps.shouldQueueNewTurn(params.targetSessionId, true) : undefined,
          onSendAttempt: () => { deliveryAttempt.started = true; },
          onAccepted: () => runAccepted(true),
        });
        if (!result) return enqueueQueuedMessage('orca report queued before send');
        if (result.reportRejected) deliveryAttempt.started = false;
        if (result.dispatched) {
          if (acceptedDidRun) {
            await runAcceptedCallback(
              params.onAcceptedCommit,
              params.targetSessionId,
              clientId,
              log,
            );
          }
          if (params.source === 'worker') revokeDirectReceipt?.confirm?.();
          return { ok: true, mode: 'dispatched', clientId,
            ...(live.agentKind ? { agentKind: live.agentKind } : {}),
            dispatchOutcome: result.dispatchOutcome, ...dispatchReceipt };
        }
        if (result.dispatchOutcome.kind === 'host-send' && result.dispatchOutcome.code === 'SESSION_RUNNING'
          && (!params.reportClientId || result.reportRejected)) {
          await rollbackAcceptedForRequeue();
          return enqueueQueuedMessage('orca inter-agent message queued after SESSION_RUNNING race');
        }
        return failureResult(result.dispatchOutcome, result.reportRejected);
      };
      if (deps.useHostSendTransaction) return await sendToInternal();
      const liveResult = deps.withSendToSessionLock
        ? await deps.withSendToSessionLock(params.targetSessionId, dispatchLive)
        : await dispatchLive();
      if (liveResult) return liveResult;
      if (imageFiles.length > 0 || params.source === 'worker') {
        return enqueueQueuedMessage('orca inter-agent message queued for no-live target');
      }
      return await sendToInternal();
    } catch (err) {
      return failureResult({
        ...createHostSendFailure(deps.isSessionRunningError(err) ? 'SESSION_RUNNING' : 'SEND_FAILED', err instanceof Error ? err.message : String(err)),
        source: params.meta.source,
        context: params.meta.context,
      });
    }
  };

  const reserveNextOrcaInterAgentMessage = async (
    params: DispatchOrcaInterAgentMessageParams,
  ): Promise<DispatchOrcaInterAgentMessageResult> => {
    const [meta, dbRow] = await Promise.all([
      deps.getSessionMeta(params.targetSessionId).catch(() => null),
      deps.getSessionRowSnapshot(params.targetSessionId),
    ]);
    if (!meta || !dbRow) {
      return {
        ok: false,
        dispatchOutcome: {
          ...createHostSendFailure('SEND_FAILED', `session ${params.targetSessionId} not found`),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }
    if (dbRow.status === 'archived' || dbRow.status === 'deleted') {
      return {
        ok: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SEND_FAILED',
            `session ${params.targetSessionId} is ${dbRow.status}`,
          ),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }

    const clientId = deps.createId();
    const createOpts = await deps.buildCreateOptsForQueuedSession(params.targetSessionId, meta);
    const workerRole = await resolveOrcaWorkerRole(deps, params);
    const senderLabel = workerRole ?? params.senderLabel;
    const senderSessionId = await resolveOrcaSenderSessionId(deps, params);
    const senderMessageClientId = senderSessionId
      ? await resolveOrcaSenderMessageClientId(deps, senderSessionId, params.senderMessageClientId)
      : undefined;
    const reportSummary = normalizeOrcaReportSummary(params.reportSummary);
    const reportOutcome = normalizeOrcaReportOutcome(params.reportOutcome);
    const queued = buildQueuedOrcaInterAgentMessage({
      clientId,
      agentMessageText: formatOrcaAgentText({
        source: params.source,
        rawContent: params.rawContent,
        reportId: clientId,
        workerId: params.workerId,
        workerRole,
        summary: reportSummary,
        outcome: reportOutcome,
      }),
      persistedContent: formatOrcaCommunicationMessage(params.source, params.rawContent),
      origin: {
        kind: 'orca',
        senderLabel,
        displayText: params.rawContent,
        ...(senderSessionId ? { senderSessionId } : {}),
        ...(senderMessageClientId ? { senderMessageClientId } : {}),
        ...(params.source === 'worker' && reportSummary ? { reportSummary } : {}),
        ...(params.source === 'worker' && reportOutcome ? { reportOutcome } : {}),
      },
      createOpts,
    });
    const callbackAlreadyRegistered = queuedAccepted.has(clientId);
    if (params.onAccepted && !callbackAlreadyRegistered) {
      registerQueuedOrcaInterAgentAcceptedCallback(
        clientId,
        params.onAccepted,
        params.onAcceptedRollback,
        params.onAcceptedCommit,
      );
    }
    let reserved: boolean;
    try {
      reserved = await deps.reserveNextQueuedMessage(
        params.targetSessionId,
        queued,
        params.onReserved,
        params.beforeReserve,
      );
    } catch (err) {
      if (!callbackAlreadyRegistered) {
        discardQueuedOrcaInterAgentAcceptedCallback(clientId);
      }
      return {
        ok: false,
        dispatchOutcome: {
          ...createHostSendFailure('SEND_FAILED', err instanceof Error ? err.message : String(err)),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }
    if (!reserved) {
      if (!callbackAlreadyRegistered) {
        discardQueuedOrcaInterAgentAcceptedCallback(clientId);
      }
      return {
        ok: false,
        dispatchOutcome: {
          ...createHostSendFailure('SEND_FAILED', `queued message ${clientId} was not reserved`),
          source: params.meta.source,
          context: params.meta.context,
        },
      };
    }
    log.info('orca inter-agent message reserved as next input', {
      targetSessionId: params.targetSessionId,
      clientId,
      source: params.source,
      senderLabel,
      context: params.meta.context,
    });
    return {
      ok: true,
      mode: 'queued',
      clientId,
      dispatchOutcome: makeQueuedDispatchOutcome(params.meta.source),
      targetTitle: dbRow.title,
      targetLastUserSendAt:
        dbRow.userSendAt !== null ? new Date(dbRow.userSendAt).toISOString() : null,
    };
  };

  return {
    dispatchOrEnqueueOrcaInterAgentMessage: async (params) => {
      const deliveryAttempt = { started: false };
      try {
        const result = await dispatchOrEnqueueOrcaInterAgentMessage(params, deliveryAttempt);
        if (params.initialTaskClientId && !deliveryAttempt.started && !result.ok && result.dispatchOutcome.kind === 'host-send') {
          return { ...result, dispatchOutcome: { ...result.dispatchOutcome, rejectedBeforeDispatch: true } };
        }
        return params.reportClientId && !result.ok && !deliveryAttempt.started
          ? { ...result, reportRejected: true }
          : result;
      } catch (error) {
        if ((!params.reportClientId && !params.initialTaskClientId) || deliveryAttempt.started) throw error;
        return {
          ok: false,
          ...(params.reportClientId ? { reportRejected: true as const } : {}),
          dispatchOutcome: {
            ...(params.initialTaskClientId ? { rejectedBeforeDispatch: true as const } : {}),
            ...createHostSendFailure('SEND_FAILED', error instanceof Error ? error.message : String(error)),
            source: params.meta.source,
            context: params.meta.context,
          },
        };
      }
    },
    reserveNextOrcaInterAgentMessage,
    registerQueuedOrcaInterAgentAcceptedCallback,
    runQueuedOrcaInterAgentAcceptedCallback,
    rollbackQueuedOrcaInterAgentAcceptedCallback,
    settleQueuedOrcaInterAgentAcceptedCallback,
    discardQueuedOrcaInterAgentAcceptedCallback,
  };
}

async function resolveOrcaWorkerRole<TSessionMeta>(
  deps: OrcaInterAgentDispatcherDeps<TSessionMeta>,
  params: Pick<DispatchOrcaInterAgentMessageParams, 'source' | 'workerId'>,
): Promise<string | undefined> {
  if (params.source !== 'worker' || !params.workerId) return undefined;
  try {
    const role = (await deps.resolveWorkerSenderLabel(params.workerId, '')).trim();
    return role || undefined;
  } catch {
    return undefined;
  }
}

async function resolveOrcaSenderSessionId<TSessionMeta>(
  deps: OrcaInterAgentDispatcherDeps<TSessionMeta>,
  params: Pick<DispatchOrcaInterAgentMessageParams, 'source' | 'workerId' | 'senderSessionId'>,
): Promise<string | undefined> {
  if (params.senderSessionId?.trim()) return params.senderSessionId.trim();
  if (!params.workerId || !deps.resolveWorkerSessionLink) return undefined;
  try {
    const link = await deps.resolveWorkerSessionLink(params.workerId);
    if (!link) return undefined;
    return params.source === 'lead' ? link.leadSessionId : link.workerSessionId;
  } catch {
    return undefined;
  }
}

async function resolveOrcaSenderMessageClientId<TSessionMeta>(
  deps: OrcaInterAgentDispatcherDeps<TSessionMeta>,
  senderSessionId: string,
  explicitClientId?: string,
): Promise<string | undefined> {
  const sanitized = sanitizeSourceMessageClientId(explicitClientId);
  if (!deps.resolveSenderMessageClientId) return sanitized;
  try {
    return sanitizeSourceMessageClientId(
      await deps.resolveSenderMessageClientId(senderSessionId, sanitized),
    );
  } catch {
    return sanitized;
  }
}

async function sendPersistedUserMessageToSession<TSessionMeta>(
  deps: OrcaInterAgentDispatcherDeps<TSessionMeta>,
  params: {
    session: PersistedUserMessageSession;
    includeRosterNote: boolean;
    dbContent: string;
    agentMessage: UserMessage;
    clientId?: string;
    source: string;
    context: string;
    origin?: AgentInputQueuedMessage['origin'];
    shouldDefer?: () => boolean;
    onSendAttempt: () => void;
    onAccepted?: () => void | Promise<void>;
  },
): Promise<(CollabDirectDispatchResult & { reportRejected?: true }) | null> {
  const { session, dbContent, agentMessage, clientId = deps.createId(), source, context, origin, onAccepted } = params;
  let turnChangeSetStarted = false;
  let rejected = false;
  const humanIntent = restoreDelegatedAutoReviewIntent(await deps.readAutoReviewHistory?.(session.id) ?? []);
  const pendingHandoff = await deps.peekPendingHandoff?.(session.id);
  const handoffMessage = pendingHandoff
    ? prependHandoffToUserMessage(agentMessage, pendingHandoff) as UserMessage
    : agentMessage;
  const rosterNote = params.includeRosterNote ? await deps.planOrcaRosterNote(session.id) : null;
  if (params.shouldDefer?.()) return null;
  const outgoingMessage = rosterNote
    ? prependNoteToWireUserMessage(handoffMessage, rosterNote.note) as UserMessage
    : handoffMessage;
  const interruptedAckAt = Math.max(0, Date.now() - 1);
  const result = await resolveCollabDispatchResult(
    async () => {
      params.onSendAttempt();
      try {
        const sendResult = await session.send(outgoingMessage, {
          planMode: false,
          throwOnStartFailure: true,
          [AUTO_REVIEW_SOURCE_CONTENT]: '',
          [AUTO_REVIEW_USER_INTENT]: humanIntent,
          [AUTO_REVIEW_DELEGATED_CONTINUATION]: true,
          onAccepted: async () => {
            await deps.createDbMessage(session.id, {
              clientId,
              role: 'user',
              content: dbContent,
              agentMeta: { ...(origin ? { origin } : {}), autoReviewUserText: { kind: 'delegated-continuation' }, delivery: 'turn' },
            });
            await deps.beginDirectTurnChangeSet(session.id, clientId);
            turnChangeSetStarted = true;
            await runAcceptedCallback(onAccepted, session.id, clientId, deps.log ?? defaultLog);
          },
        });
        rejected = !sendResult.accepted;
        if (sendResult.accepted) rosterNote?.accept();
        if (pendingHandoff && sendResult.accepted) deps.consumePendingHandoff?.(session.id);
        if (sendResult.accepted) await deps.onDirectInputDispatched?.(session.id, interruptedAckAt);
        return sendResult;
      } finally {
        deps.onDirectSendSettled?.(session.id);
      }
    },
    { source, context },
  );
  if (turnChangeSetStarted && !result.dispatched) {
    deps.abortDirectTurnChangeSet(session.id);
  }
  return { ...result, ...(rejected ? { reportRejected: true as const } : {}) };
}

function makeQueuedDispatchOutcome(source: string): CollabDispatchQueuedOutcome {
  return {
    kind: 'session-dispatch',
    source,
    dispatched: true,
    wakeKind: 'queued',
  };
}

export function rebuildQueuedOrcaLeadMessage(
  entry: AgentInputQueuedMessage,
  rawContent: string,
  workerId?: string,
): AgentInputQueuedMessage {
  const agentMessageText = formatAgentMessage('lead', rawContent, workerId);
  const persistedContent = formatOrcaCommunicationMessage('lead', rawContent);
  return {
    ...entry,
    text: agentMessageText,
    persistedContent,
    chatMessage: {
      ...entry.chatMessage,
      content: persistedContent,
    },
    ...(entry.origin?.kind === 'orca'
      ? { origin: { ...entry.origin, displayText: rawContent } }
      : {}),
  };
}

export function rebuildQueuedOrcaWorkerMessage(
  entry: AgentInputQueuedMessage,
  rawContent: string,
  workerId: string,
  workerRole?: string,
): AgentInputQueuedMessage {
  const agentMessageText = formatOrcaAgentText({
    source: 'worker',
    rawContent,
    reportId: entry.clientId,
    workerId,
    workerRole,
    outcome: entry.origin?.kind === 'orca' ? normalizeOrcaReportOutcome(entry.origin.reportOutcome) : undefined,
  });
  const persistedContent = formatOrcaCommunicationMessage('worker', rawContent);
  return {
    ...entry,
    text: agentMessageText,
    persistedContent,
    chatMessage: {
      ...entry.chatMessage,
      content: persistedContent,
    },
    ...(entry.origin?.kind === 'orca'
      ? { origin: { ...withoutReportSummary(entry.origin), displayText: rawContent } }
      : {}),
  };
}

function withoutReportSummary<T extends { reportSummary?: string }>(origin: T): Omit<T, 'reportSummary'> {
  const { reportSummary: _summary, ...rest } = origin;
  return rest;
}

export { formatOrcaPeerAgentText, rebuildQueuedOrcaPeerMessage };

export function formatOrcaAgentText(params: {
  source: OrcaInterAgentMessageSource;
  rawContent: string;
  reportId: string;
  workerId?: string;
  workerRole?: string;
  summary?: string;
  outcome?: OrcaReportOutcome;
}): string {
  if (params.source === 'worker' && shouldSendOrcaReportNotice(params.rawContent)) {
    return formatOrcaReportNotice({
      rawContent: params.rawContent,
      reportId: params.reportId,
      ...(params.workerId ? { workerId: params.workerId } : {}),
      ...(params.workerRole ? { workerRole: params.workerRole } : {}),
      ...(params.summary ? { summary: params.summary } : {}),
      ...(params.outcome ? { outcome: params.outcome } : {}),
    });
  }
  return formatAgentMessage(params.source, params.rawContent, params.workerId, params.workerRole);
}

function buildQueuedOrcaInterAgentMessage(params: {
  clientId: string;
  agentMessageText: string;
  persistedContent: string;
  origin: NonNullable<AgentInputQueuedMessage['origin']>;
  createOpts: AgentInputCreateOpts;
  files?: AgentInputSerializedFile[];
  silent?: boolean;
}): AgentInputQueuedMessage {
  const createdAt = new Date().toISOString();
  return {
    clientId: params.clientId,
    text: params.agentMessageText,
    autoReviewUserText: { kind: 'delegated-continuation' },
    persistedContent: params.persistedContent,
    model: params.createOpts.model,
    effort: params.createOpts.effort ?? '',
    permissionMode: params.createOpts.permissionMode ?? 'bypassPermissions',
    workingDir: params.createOpts.workingDir,
    vendorOptions: params.createOpts.vendorOptions,
    ...(params.files?.length ? { files: params.files } : {}),
    ...(params.silent === true ? { silent: true as const } : {}),
    chatMessage: {
      clientId: params.clientId,
      role: 'user',
      content: params.persistedContent,
      createdAt,
    },
    createOpts: params.createOpts,
    origin: params.origin,
  };
}
