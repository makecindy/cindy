import { createHash } from 'node:crypto';
import type { WorkerLifecycleWriter } from '../localDb/orcaTeamStore.js';
import type {
  OrcaLeadAssignmentReportCoverage,
  OrcaLeadAssignmentSettlementState,
} from '../localDb/orcaPeerCollabStore.js';
import type { OrcaPeerCollabHub } from './orcaPeerCollabHub.js';
import type { WorkerQueuedReportIdentity } from './orcaWorkerReportQueue.js';
import type { DataOwnerBroadcastScope } from '../device-link/broadcastTapCore.js';
import { publishMemberChange } from '../device-link/invoke-context.js';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import { normalizeOrcaWorkerLabel, normalizeOrcaWorkerRole } from '@cindy/maker-shared/orca-team';
import { ORCA_AUTO_BRIDGE_FAILURE_MARKER } from '@cindy/maker-shared/message-sender';

import { isOrcaPeerDeliveryItem, type AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import {
  isLeadAuthoredOrcaQueueItem,
  resolveEnteredLeadAssignmentIds,
  resolvePrimaryLeadAssignmentClientId,
  type ActiveTurnDeliveredSnapshot,
} from './orcaTurnAttribution.js';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import type {
  CollabDispatchFailureOutcome,
  CollabDispatchQueuedOutcome,
  CollabDispatchSuccessOutcome,
} from './collabSendOutcome.js';
import { AcceptedCallbackDispatchCancelled } from './acceptedCallbackRunner.js';
import {
  dropLeadDispatchFact,
  forgetLeadDispatchLedger,
  noteLeadDispatchFact,
  sessionInstanceToken,
} from './orcaDispatchClaims.js';
import { rebuildQueuedOrcaLeadMessage } from './orcaInterAgentDispatcher.js';
import { isOrcaCollaborationMessage } from './orcaQueueNote.js';
import {
  createSessionQueueControlService,
  type UnsupportedQueueSnapshot,
  type QueuedSteerFallbackReason,
  type QueuedSteerOutcome,
  type SessionQueueHoldGate,
} from './sessionQueueControl.js';
import type { OrcaSteerFallbackReason } from './orcaInterAgentDispatcher.js';
import type { RemoteWorkerReportContext } from './orcaRemoteWorkerRuntime.js';

export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';
export type OrcaWorkerEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

export interface OrcaWorkerRecordSnapshot {
  id: string;
  teamId: string;
  leadSessionId: string;
  sessionId: string;
  status: OrcaWorkerStatus;
  label: string | null;
  role: string;
  focused: boolean;
  idleSince: string | null;
  session: {
    title: string;
    agentKind: EngineKind;
    model: string;
    effort: string | null;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
  };
}

export interface OrcaWorkerLinkSnapshot {
  workerId: string;
  teamId: string;
  workerSessionId: string;
  leadSessionId: string;
}

export type SendToWorkerFailureCode =
  'NOT_FOUND' | 'ARCHIVED' | 'DELETED' | 'BUSY' | 'AGENT_NOT_READY' | 'INVALID_ARGS' | 'INTERNAL' | 'DELIVERY_UNKNOWN';

export type SendToWorkerResult =
  | {
      ok: true;
      workerId: string;
      workerSessionId: string;
      workerLabel?: string;
      workerRole?: string;
      agentKind: EngineKind;
      wakeKind: 'resumed' | 'already-active' | 'queued' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      queuedMessageId?: string;
      steerFallbackReason?: OrcaSteerFallbackReason;
      supersededFailureNotices?: WithdrawnFailureNotice[];
    }
  | {
      ok: false;
      errorCode: SendToWorkerFailureCode;
      message: string;
    };

export type WorkerInterruptStopOutcome =
  'requested' | 'waiting-for-safe-point' | 'no-active-turn' | 'unconfirmed' | 'unsupported';

export type InterruptWorkerResult =
  | {
      ok: true;
      workerId: string;
      workerSessionId: string;
      workerLabel?: string;
      workerRole?: string;
      agentKind: EngineKind;
      queuedMessageId: string;
      stopOutcome: WorkerInterruptStopOutcome;
      queuePaused: boolean;
      supersededFailureNotices?: WithdrawnFailureNotice[];
    }
  | { ok: false; errorCode: SendToWorkerFailureCode; message: string };

export type DispatchWorkerMessageResult =
  | {
      ok: true;
      mode: 'dispatched' | 'queued' | 'steered';
      agentKind?: EngineKind;
      clientId: string;
      dispatchOutcome: CollabDispatchSuccessOutcome | CollabDispatchQueuedOutcome;
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      steerFallbackReason?: OrcaSteerFallbackReason;
    }
  | {
      ok: false;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

export interface DispatchWorkerTaskParams {
  initialTaskClientId?: string;
  targetSessionId: string;
  message: string;
  imagePaths?: string[];
  hostContinuation?: (item: AgentInputQueuedMessage) => boolean | Promise<boolean>;
  dispatchMeta: {
    source: string;
    context: string;
  };
}

export type DispatchWorkerTaskResult =
  | {
      dispatched: true;
      queued?: false;
      dispatchOutcome: CollabDispatchSuccessOutcome;
      agentKind: EngineKind;
      wakeKind: 'resumed' | 'already-active' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
    }
  | {
      dispatched: false;
      queued: true;
      dispatchOutcome: CollabDispatchQueuedOutcome;
      agentKind: EngineKind;
      wakeKind: 'queued';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      queuedMessageId: string;
      steerFallbackReason?: OrcaSteerFallbackReason;
    }
  | {
      dispatched: false;
      queued?: false;
      dispatchOutcome: CollabDispatchFailureOutcome;
    };

export type OrcaOkResult =
  | { ok: true; workerId?: string; withdrawnFailureNotices?: number; remoteRuntimeRetained?: true }
  | { ok: false; errorCode: string; message: string };

export const ORCA_AUTO_BRIDGE_FAILURE_HEADER = ORCA_AUTO_BRIDGE_FAILURE_MARKER;

const MAX_WITHDRAWN_FAILURE_NOTICE_TEXT = 1200;

export interface WithdrawnFailureNotice {
  queuedMessageId: string;
  text: string;
}

const WORKER_ACP_SWITCH_HINT =
  'For an ACP Worker, switch only when the user authorizes it and specify both a local built-in agent and model.';

export function buildWorkerFailureRecoveryNote(workerSessionId: string): string {
  return (
    '(Host note: this Worker is kept as it is: its conversation, working directory and uncommitted changes ' +
    `are intact, and its status is now error. To retry or continue, send_to_worker to the same worker (session_id: ${workerSessionId}). ` +
    'For a usage limit, keep the selected model and let its provider group try another account. Once those accounts are exhausted, continue this Worker using its configured model fallback order. Report the limit if no configured candidate can continue. ' +
    'For a requested route change use set_worker_runtime (models and sources from list_available_models; local Workers only). ' +
    `${WORKER_ACP_SWITCH_HINT} ` +
    'Then use send_to_worker: the new route starts with this conversation. ' +
    'Archiving it and creating a replacement starts over without this context.)'
  );
}

const SUBSCRIPTION_ROUTE_FAILURE = /\[(SUBSCRIPTION_ACCOUNT_(?:LIMITED|UNAVAILABLE|LOGIN_REQUIRED|SIGNING_IN))\]/;

export function workerRouteFailureHint(message: string): string | null {
  const code = SUBSCRIPTION_ROUTE_FAILURE.exec(message)?.[1];
  if (!code) return null;
  const resetAtMs = Number(/resetAtMs=(\d+)/.exec(message)?.[1]);
  const reason = code === 'SUBSCRIPTION_ACCOUNT_LIMITED'
    ? `its subscription account is at its usage limit${Number.isFinite(resetAtMs) && resetAtMs > 0 ? ` until ${new Date(resetAtMs).toISOString()}` : ''}`
    : code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' || code === 'SUBSCRIPTION_ACCOUNT_SIGNING_IN'
      ? 'its subscription account needs the user to sign in again'
      : 'its subscription account is unavailable';
  return (
    `The message was not delivered: the Worker's current route cannot start because ${reason}. ` +
    'Its conversation, working directory and changes are kept. Keep the selected model when changing accounts. After those accounts are exhausted, follow the configured model fallback order. To choose another source use ' +
    'set_worker_runtime (list_available_models lists models and sources; the same subscription source can move ' +
    'it to another of its accounts that has quota), then send_to_worker again; or wait and send then.'
  );
}

export type UpdateWorkerResult =
  | { ok: true; workerId: string; role: string; label: string | null }
  | {
      ok: false;
      errorCode:
        | 'WORKER_NOT_FOUND'
        | 'INVALID_PARAMS'
        | 'DUPLICATE_LABEL'
        | 'WORKER_STATE_CHANGED'
        | 'INTERNAL';
      message: string;
    };

export type WorkerQueuedMessageFailureCode =
  | 'UNSUPPORTED_CAPABILITY'
  | 'WORKER_NOT_FOUND'
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'NOT_LEAD_MESSAGE'
  | 'NOT_ORCA_MESSAGE'
  | 'MESSAGE_CONSUMING'
  | 'MESSAGE_HELD'
  | 'QUEUE_HELD_BOUNDARY'
  | 'QUEUE_HAS_HELD'
  | 'QUEUE_CHANGED'
  | 'INVALID_ARGS'
  | 'INTERNAL';

export interface WorkerQueuedMessageSnapshot {
  queuedMessageId: string;
  position: number;
  source: 'lead' | 'worker' | 'user' | 'scheduler';
  content: string;
  consuming: boolean;
  held: boolean;
}

export type WorkerQueuedMessageControlResult =
  | { ok: true; workerId: string; queuedMessageId: string }
  | { ok: false; errorCode: WorkerQueuedMessageFailureCode; message: string };

type WorkerQueuedMessageFailure = { ok: false; errorCode: WorkerQueuedMessageFailureCode; message: string };

export type SteerWorkerQueuedMessageResult =
  | {
      ok: true;
      workerId: string | null;
      queuedMessageId: string;
      delivery: 'steered' | 'queued';
      reason?: QueuedSteerFallbackReason;
    }
  | WorkerQueuedMessageFailure;

export type MoveWorkerQueuedMessageResult =
  | { ok: true; workerId: string | null; queuedMessageId: string; position: number }
  | WorkerQueuedMessageFailure;

export type HoldWorkerQueuedMessageResult =
  | { ok: true; workerId: string | null; queuedMessageId: string }
  | WorkerQueuedMessageFailure;

export type ListWorkerQueuedMessagesResult =
  | UnsupportedQueueSnapshot
  | {
      ok: true;
      workerId: string | null;
      workerSessionId: string;
      status: OrcaWorkerStatus | 'lead';
      isWorking: boolean;
      willQueue: boolean;
      queuePaused: boolean;
      queueHeld: boolean;
      messages: WorkerQueuedMessageSnapshot[];
    }
  | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string };

export type MergeWorkerQueuedMessagesResult =
  | {
      ok: true;
      workerId: string;
      queuedMessageId: string;
      messages: WorkerQueuedMessageSnapshot[];
    }
  | {
      ok: false;
      errorCode: WorkerQueuedMessageFailureCode;
      message: string;
      messages?: WorkerQueuedMessageSnapshot[];
    };

export interface WorkerReportReceipt {
  delivered: boolean;
  queuedMessageId?: string;
  deliveryUnknown?: boolean;
  assignmentId?: string;
  assignmentIds?: readonly string[];
}

export type PeerLeadAssignmentStatus =
  | 'active'
  | 'waiting_peer'
  | 'settled'
  | 'reminded'
  | 'delivery_unknown';

export interface PeerLeadAssignmentSnapshot {
  assignmentId: string;
  workerId: string;
  leadSessionId: string;
  status: PeerLeadAssignmentStatus;
}

export type WorkerReportWithdrawalStanding = 'covered' | 'last' | 'other-assignment' | 'untracked';

export interface WorkerTerminalTurnParams {
  sessionId: string;
  status: 'done' | 'error';
  finalText: string;
  diagnostic?: string;
  capture?: WorkerTerminalTurnCapture;
  sourceMessageClientId?: string;
  remoteReport?: RemoteWorkerReportContext;
}

export interface OrcaManualInterruptSnapshot {
  markedAt: number;
  reason: string;
}

export interface WorkerTerminalTurnCapture {
  sessionId: string;
  manualInterrupt: OrcaManualInterruptSnapshot | null;
  autoBridgeIdentity: object | null;
  runtime?: { getTurnGeneration?(): number } | null;
  turnGeneration?: number;
  sourceMessageClientId?: string;
  deliveredTurn?: ActiveTurnDeliveredSnapshot | null;
}

export interface CaptureWorkerTerminalTurnOptions {
  deliveredTurn?: ActiveTurnDeliveredSnapshot | null;
  vendorTurnGeneration?: number;
  sessionInstanceId?: string;
}

export function rebaseRestoredWorkerTerminal(
  capture: WorkerTerminalTurnCapture | undefined,
  runtime: WorkerTerminalTurnCapture['runtime'],
): WorkerTerminalTurnCapture | undefined {
  return capture ? { ...capture, runtime: runtime ?? null, turnGeneration: runtime?.getTurnGeneration?.() } : undefined;
}

export interface OrcaDeliveryPermissionBaseline {
  mode: string;
  planEnabled: boolean;
}

export interface OrcaDeliverySessionRowSnapshot {
  status: string;
  sideChatClosePending?: boolean;
  clearedAt: number | null;
  permissionMode: string;
  planModeEnabled: boolean;
}

export interface OrcaDeliveryLiveSnapshot {
  stablePermissionModeState: { mode: string | null } | null;
  stablePlanModeState: { enabled: boolean } | null;
}

export type OrcaDeliveryVerdict = 'ok' | 'task-gone' | 'permissions-changing' | 'permissions-changed';

export function captureOrcaDeliveryBaselines(input: {
  row: OrcaDeliverySessionRowSnapshot | null;
  live: OrcaDeliveryLiveSnapshot | null;
}): {
  clearedAtAtCapture: number | null;
  persistedAtCapture: OrcaDeliveryPermissionBaseline | null;
  liveAtCapture: OrcaDeliveryPermissionBaseline | null;
} {
  const livePermission = input.live?.stablePermissionModeState;
  const livePlan = input.live?.stablePlanModeState;
  return {
    clearedAtAtCapture: input.row?.clearedAt ?? null,
    persistedAtCapture: input.row
      ? { mode: input.row.permissionMode, planEnabled: input.row.planModeEnabled }
      : null,
    liveAtCapture: livePermission?.mode && livePlan
      ? { mode: livePermission.mode, planEnabled: livePlan.enabled }
      : null,
  };
}

export function evaluateOrcaDeliveryScope(input: {
  clearedAtAtCapture: number | null;
  persistedAtCapture: OrcaDeliveryPermissionBaseline | null;
  liveAtCapture: OrcaDeliveryPermissionBaseline | null;
  allowColdStartupLead?: boolean;
  row: OrcaDeliverySessionRowSnapshot | null;
  live: OrcaDeliveryLiveSnapshot | null;
}): OrcaDeliveryVerdict {
  const { row, live } = input;
  if (!row || row.status === 'deleted' || row.sideChatClosePending
    || row.clearedAt !== input.clearedAtAtCapture) return 'task-gone';
  if (live) {
    const permission = live.stablePermissionModeState;
    const plan = live.stablePlanModeState;
    if (!permission?.mode || !plan) return 'permissions-changing';
    const persisted = input.persistedAtCapture;
    const baseline = input.liveAtCapture ?? (input.allowColdStartupLead && persisted
      && row.permissionMode === persisted.mode && row.planModeEnabled === persisted.planEnabled ? persisted : null);
    if (!baseline || permission.mode !== baseline.mode || plan.enabled !== baseline.planEnabled) return 'permissions-changed';
    return 'ok';
  }
  if (!input.persistedAtCapture
    || row.permissionMode !== input.persistedAtCapture.mode
    || row.planModeEnabled !== input.persistedAtCapture.planEnabled) return 'permissions-changed';
  return 'ok';
}

export interface OrcaTeamServiceDeps {
  captureControlAuthority?(leadSessionId: string): Promise<() => Promise<void>>;
  captureDeliveryAuthority?(leadSessionId: string, startupContinuation?: true): Promise<() => Promise<void>>;
  getWorkerLinkBySessionId(workerSessionId: string): Promise<OrcaWorkerLinkSnapshot | null>;
  getWorkerLinkByWorkerId(workerId: string): Promise<OrcaWorkerLinkSnapshot | null>;
  listWorkersByLead(leadSessionId: string): Promise<OrcaWorkerRecordSnapshot[]>;
  getLiveSession(sessionId: string): {
    isTurnRunning(): boolean;
    getTurnGeneration?(): number;
    hasLiveBackgroundWork?(): Promise<boolean>;
  } | null;
  resumeWorkerSession(
    worker: OrcaWorkerRecordSnapshot,
    link: OrcaWorkerLinkSnapshot,
  ): Promise<void>;
  hasPendingAgentSwitch?(sessionId: string): boolean;
  updateWorkerIdentity: (input: {
    leadSessionId?: string;
    workerId: string;
    role: string;
    label: string | null;
    previousRole: string;
    previousLabel: string | null;
  }, assertCurrent?: () => void) => Promise<{ ok: true } | { ok: false; errorCode: 'NOT_FOUND' | 'DUPLICATE_LABEL' }>;
  cancelWorkerResume?(sessionId: string): void;
  updateWorkerStatus(workerId: string, status: OrcaWorkerStatus): Promise<void>;
  markWorkerIdle(workerId: string): Promise<void>;
  markWorkerIdleIfStatus(workerId: string, expectedStatus: 'done'): Promise<boolean>;
  restoreWorkerDoneIfIdle(workerId: string): Promise<boolean>;
  closeWorkerSession(sessionId: string, beforeClose?: () => Promise<void>, intent?: 'archive'): Promise<void>;
  closeWorkerSessionIfIdle(sessionId: string, sendLockHeld?: boolean, options?: { intent: 'explicit-release' }): Promise<boolean>;
  hasPendingWorkerInput(sessionId: string): Promise<boolean>;
  hasSendToSessionLock(sessionId: string): boolean;
  withSessionSendLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  isRemoteWorkerSession?(sessionId: string): Promise<boolean>;
  archiveWorkerSession(sessionId: string, beforeMutation?: () => Promise<void>, assertCurrent?: () => void): Promise<void>;
  getManualInterrupt(sessionId: string): OrcaManualInterruptSnapshot | null;
  clearManualInterrupt(sessionId: string): void;
  restoreManualInterrupt(sessionId: string, snapshot: OrcaManualInterruptSnapshot): void;
  forgetWorkerSession?(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string, scope?: DataOwnerBroadcastScope): void;
  onLeadWorkerReportsSettled?(leadSessionId: string): void;
  dispatchWorkerMessage(params: {
    targetSessionId: string;
    message: string;
    workerId: string;
    delivery?: 'queue' | 'steer';
    initialTask?: boolean;
    initialTaskClientId?: string;
    imagePaths?: string[];
    hostContinuation?: DispatchWorkerTaskParams['hostContinuation'];
    dispatchMeta: {
      source: string;
      context: string;
    };
    onAccepted?: () => void | Promise<void>;
    onAcceptedRollback?: () => void | Promise<void>;
    onAcceptedCommit?: () => void | Promise<void>;
  }): Promise<DispatchWorkerMessageResult>;
  reserveWorkerMessage(params: {
    targetSessionId: string;
    message: string;
    workerId: string;
    dispatchMeta: { source: string; context: string };
    beforeReserve?: () => Promise<void>;
    onReserved?: () => void | Promise<void>;
    onAccepted?: () => void | Promise<void>;
    onAcceptedRollback?: () => void | Promise<void>;
    onAcceptedCommit?: () => void | Promise<void>;
  }): Promise<DispatchWorkerMessageResult>;
  requestWorkerInterrupt(sessionId: string): Promise<{
    stopOutcome: WorkerInterruptStopOutcome;
    queuePaused: boolean;
  }>;
  getWorkerQueuePaused(sessionId: string): boolean;
  getActiveInputClientId?(sessionId: string, vendorGeneration?: number): string | null;
  getActiveTurnDeliveredInputs?(
    sessionId: string,
    opts?: { vendorTurnGeneration?: number; sessionInstanceId?: string },
  ): ActiveTurnDeliveredSnapshot | null;
  getPeerCollabHub?(): Pick<
    OrcaPeerCollabHub,
    | 'isEnabled'
    | 'resolveTurnLeadAssignments'
    | 'evaluateWorkerTurnPeerState'
    | 'recordLeadAssignmentSettlement'
    | 'getLeadAssignmentReportCoverage'
  > | null;
  holdQueuedMessage(sessionId: string, clientId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
  releaseQueueHold(sessionId: string, gate?: SessionQueueHoldGate, clientId?: string): void | Promise<void>;
  sendAutoBridgeToLead(
    leadSessionId: string,
    message: string,
    workerId: string,
    report?: WorkerTerminalTurnParams['remoteReport'],
    reportClientId?: string,
    sourceMessageClientId?: string,
  ): Promise<{
    accepted: boolean;
    reportRejected?: true;
    deliveryUnknown?: true;
    delivered?: true;
    queuedMessageId?: string;
  }>;
  getSessionQueueSnapshot(sessionId: string): Promise<{
    pendingQueue: AgentInputQueuedMessage[];
    steeringClientIds: string[];
    consumingClientIds: string[];
    inspectionMessages?: WorkerQueuedMessageSnapshot[];
    isWorking: boolean;
    willQueue: boolean;
    queuePaused: boolean;
    queueHeld?: boolean;
  } | UnsupportedQueueSnapshot>;
  ensureWorkerQueueRestored(sessionId: string): Promise<boolean | UnsupportedQueueSnapshot>;
  removeQueuedMessage(sessionId: string, clientId: string, expected?: AgentInputQueuedMessage): boolean;
  replaceQueuedMessage(sessionId: string, clientId: string, next: AgentInputQueuedMessage, expected?: AgentInputQueuedMessage): boolean;
  steerStoredQueuedMessage(sessionId: string, clientId: string): Promise<QueuedSteerOutcome>;
  moveQueuedMessage(sessionId: string, clientId: string, position: number): number | null | 'locked';
  mergeQueuedMessages(
    sessionId: string,
    clientIds: readonly string[],
    buildReplacement: (
      targets: readonly AgentInputQueuedMessage[],
    ) => AgentInputQueuedMessage | null,
  ): boolean;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

type IdleWorkerOptions = { deferredRetry?: boolean; assertCurrent?: () => Promise<void>; assertDeliveryCurrent?: () => Promise<void>; writer?: WorkerLifecycleWriter };

export interface OrcaTeamService {
  dispatchWorkerTask(params: DispatchWorkerTaskParams, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult>;
  sendToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
  }, assertCurrent?: () => Promise<void>): Promise<SendToWorkerResult>;
  interruptWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
  }): Promise<InterruptWorkerResult>;
  idleWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    expectedStatus?: 'done';
  }, opts?: IdleWorkerOptions): Promise<OrcaOkResult>;
  archiveWorker(params: { callerLeadSessionId: string; workerId: string; onlyIfIdle?: boolean; beforeArchive?: () => Promise<void>; assertCurrent?: () => void; writer?: WorkerLifecycleWriter; preserveErrorStatus?: boolean }): Promise<OrcaOkResult>;
  completeSettledRemoteWorkerArchive(link: OrcaWorkerLinkSnapshot, assertCurrent: () => void): Promise<number>;
  updateWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    role?: string;
    label?: string;
  }, assertCurrent?: () => void): Promise<UpdateWorkerResult>;
  resolveWorkerSession(params: { callerLeadSessionId: string; workerId: string }): Promise<
    | { ok: true; workerId: string; sessionId: string }
    | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string }
  >;
  listWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }): Promise<ListWorkerQueuedMessagesResult>;
  updateWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }): Promise<WorkerQueuedMessageControlResult>;
  cancelWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }): Promise<WorkerQueuedMessageControlResult>;
  mergeWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageIds: string[];
    message: string;
  }): Promise<MergeWorkerQueuedMessagesResult>;
  steerWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<SteerWorkerQueuedMessageResult>;
  moveWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }): Promise<MoveWorkerQueuedMessageResult>;
  holdWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<HoldWorkerQueuedMessageResult>;
  releaseOwnQueueHold(params: {
    callerLeadSessionId: string;
    queuedMessageId?: string;
  }): Promise<{ ok: true; released: true } | WorkerQueuedMessageFailure>;
  captureWorkerText(sessionId: string, text: string, opts?: { isFinal?: boolean }): void;
  clearAutoBridgeState(sessionId: string): void;
  forgetSessionMemoryState(sessionId: string): void;
  captureLocalWorkerReport(
    sessionId: string,
    opts?: { assignmentId?: string; assignmentIds?: readonly string[] },
  ): (accepted: boolean, receipt?: WorkerReportReceipt) => Promise<void>;
  getWorkerPendingLeadAssignments(sessionId: string): PeerLeadAssignmentSnapshot[];
  restoreWorkerLeadAssignments(
    sessionId: string,
    assignments: readonly PeerLeadAssignmentSnapshot[],
  ): void;
  workerReportWithdrawalStanding(
    sessionId: string,
    queuedMessageId: string,
    liveQueuedReports?: readonly WorkerQueuedReportIdentity[],
  ): WorkerReportWithdrawalStanding;
  resolveWorkerReportWithdrawalStanding(
    sessionId: string,
    queuedMessageId: string,
    liveQueuedReports?: readonly WorkerQueuedReportIdentity[],
  ): Promise<WorkerReportWithdrawalStanding>;
  forgetWorkerQueuedReports(sessionId: string, queuedMessageIds: readonly string[]): void;
  adoptWorkerQueuedReport(
    sessionId: string,
    queuedMessageId: string,
    absorbedQueuedMessageIds?: readonly string[],
  ): void | Promise<void>;
  settleReportedWorker(
    capture: WorkerTerminalTurnCapture,
    commit?: (markWorkerDone: boolean) => Promise<boolean>,
  ): Promise<void>;
  hasPendingWorkerReports(leadSessionId: string): boolean;
  hasPendingWorkerReport(workerSessionId: string): boolean;
  restoreWorkerPendingReport(sessionId: string, input: { workerId: string; leadSessionId: string }): void;
  prepareRestoredLeadDispatchAcceptance(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): Promise<{
    accepted: () => Promise<void>;
    rollback: () => Promise<void>;
    commit: () => Promise<void>;
  } | undefined>;
  handleWorkerTurnStarted(sessionId: string): Promise<void>;
  handleWorkerRejectedInput(params: {
    sessionId: string;
    clientId: string;
    error: string | null;
    location?: 'queue-head' | 'active-turn';
  }): Promise<void>;
  captureWorkerTerminalTurn(
    sessionId: string,
    opts?: CaptureWorkerTerminalTurnOptions,
  ): WorkerTerminalTurnCapture;
  noteWorkerProductTerminal(capture: WorkerTerminalTurnCapture | undefined): void;
  handleWorkerTerminalTurn(params: WorkerTerminalTurnParams): Promise<void>;
}

interface AutoBridgeState {
  pending: boolean;
  deliveredReports: number;
  queuedReportIds: Set<string>;
  reportsInFlight: Set<Promise<void>>;
  terminalObserved: boolean;
  productTerminal?: Pick<WorkerTerminalTurnCapture, 'runtime' | 'turnGeneration'>;
  ready: boolean;
  inFlight: boolean;
  workerId: string;
  leadSessionId: string;
  capturedText: string;
  retryAfterRejectedDelivery: boolean;
  deferred?: {
    status: 'done' | 'error';
    finalText: string;
    diagnostic?: string;
    sourceMessageClientId?: string;
    remoteReport?: WorkerTerminalTurnParams['remoteReport'];
  };
}

const MAX_CAPTURED_TEXT = 8192;
const MAX_FORGOTTEN_PEER_REPORT_ASSIGNMENTS = 64;

interface PeerAssignmentReportCoverage {
  deliveredReports: number;
  persistedDelivered?: boolean;
  queuedReportIds: Set<string>;
}

export function findFocusTargetWorker<
  T extends { id: string; sessionId: string; label: string | null },
>(workers: readonly T[], ref: string): T | null {
  const canonicalLabel = ref.toLowerCase();
  return (
    workers.find((w) => w.id === ref || w.sessionId === ref) ??
    workers.find((w) => w.label?.toLowerCase() === canonicalLabel) ??
    null
  );
}

export function createOrcaTeamService(deps: OrcaTeamServiceDeps): OrcaTeamService {
  const autoBridge = new Map<string, AutoBridgeState>();
  const peerLeadAssignments = new Map<string, Map<string, PeerLeadAssignmentSnapshot>>();
  const peerLeadReportUncertain = new Map<string, Set<string>>();
  const peerLeadErrorSettled = new Map<string, Set<string>>();
  const peerLeadReportReserved = new Map<string, Set<string>>();
  const peerSessionReportsInFlight = new Map<string, Set<Promise<void>>>();
  const peerUnresolvedExplicitReports = new Map<
    string,
    Array<{
      capturedDelivered: ActiveTurnDeliveredSnapshot;
      sessionInstanceId: string | null;
      vendorTurnGeneration: number | null;
      kind: 'confirmed' | 'unknown';
      delivered?: boolean;
      queuedMessageId?: string;
    }>
  >();
  const peerReportCoverage = new Map<string, Map<string, PeerAssignmentReportCoverage>>();
  const peerForgottenReportAssignments = new Map<string, Map<string, Set<string>>>();
  const peerBridgedTurns = new Map<string, Set<string>>();
  const peerCapturedText = new Map<string, string>();

  function recordPeerAssignmentReportCoverage(
    sessionId: string,
    assignmentIds: readonly string[],
    input: { delivered?: boolean; queuedMessageId?: string },
  ): void {
    if (assignmentIds.length === 0) return;
    if (!input.delivered && !input.queuedMessageId) return;
    let byAssignment = peerReportCoverage.get(sessionId);
    if (!byAssignment) {
      byAssignment = new Map();
      peerReportCoverage.set(sessionId, byAssignment);
    }
    for (const assignmentId of assignmentIds) {
      let bucket = byAssignment.get(assignmentId);
      if (!bucket) {
        bucket = { deliveredReports: 0, queuedReportIds: new Set() };
        byAssignment.set(assignmentId, bucket);
      }
      if (input.delivered) bucket.deliveredReports += 1;
      else if (input.queuedMessageId) bucket.queuedReportIds.add(input.queuedMessageId);
    }
  }

  function hydratePeerReportCoverageFromPersisted(
    sessionId: string,
    persistedCoverage: Record<string, OrcaLeadAssignmentReportCoverage> | undefined,
    liveQueuedReports?: readonly WorkerQueuedReportIdentity[],
  ): void {
    if (!persistedCoverage) return;
    const entries = Object.entries(persistedCoverage);
    if (entries.length === 0) return;
    let liveIdToSurvivor: Map<string, string> | null = null;
    if (liveQueuedReports) {
      liveIdToSurvivor = new Map();
      for (const item of liveQueuedReports) {
        liveIdToSurvivor.set(item.queuedMessageId, item.queuedMessageId);
        if (item.mergedDeliveryClientIds) {
          for (const mergedId of item.mergedDeliveryClientIds) {
            if (mergedId) liveIdToSurvivor.set(mergedId, item.queuedMessageId);
          }
        }
      }
    }
    const forgotten = peerForgottenReportAssignments.get(sessionId);
    let byAssignment = peerReportCoverage.get(sessionId);
    for (const [assignmentId, cov] of entries) {
      const liveIds: string[] = [];
      if (cov.queuedReportIds) {
        for (const reportId of cov.queuedReportIds) {
          if (liveIdToSurvivor) {
            const survivor = liveIdToSurvivor.get(reportId);
            if (survivor) liveIds.push(survivor);
          } else if (!forgotten?.get(reportId)?.has(assignmentId)) {
            liveIds.push(reportId);
          }
        }
      }
      const delivered = cov.delivered === true;
      if (!delivered && liveIds.length === 0) continue;
      if (!byAssignment) {
        byAssignment = new Map();
        peerReportCoverage.set(sessionId, byAssignment);
      }
      let bucket = byAssignment.get(assignmentId);
      if (!bucket) {
        bucket = { deliveredReports: 0, queuedReportIds: new Set() };
        byAssignment.set(assignmentId, bucket);
      }
      if (delivered) bucket.persistedDelivered = true;
      for (const id of liveIds) bucket.queuedReportIds.add(id);
    }
  }

  function evaluateWithdrawalStanding(
    sessionId: string,
    queuedMessageId: string,
    liveQueuedReports?: readonly WorkerQueuedReportIdentity[],
  ): WorkerReportWithdrawalStanding {
    const peerBuckets = peerReportCoverage.get(sessionId);
    let liveItemIdSets: Set<string>[] | null = null;
    let targetIdSet: Set<string> | null = null;
    if (liveQueuedReports) {
      liveItemIdSets = liveQueuedReports.map((item) => {
        const set = new Set<string>([item.queuedMessageId]);
        if (item.mergedDeliveryClientIds) {
          for (const mergedId of item.mergedDeliveryClientIds) {
            if (mergedId) set.add(mergedId);
          }
        }
        if (item.queuedMessageId === queuedMessageId) targetIdSet = set;
        return set;
      });
      targetIdSet ??= new Set<string>([queuedMessageId]);
    }
    if (peerBuckets && peerBuckets.size > 0) {
      let matchedAny = false;
      let isLastForAny = false;
      for (const bucket of peerBuckets.values()) {
        const isDelivered = bucket.deliveredReports > 0 || bucket.persistedDelivered === true;
        if (liveItemIdSets && targetIdSet) {
          let matchesTarget = false;
          for (const id of targetIdSet) {
            if (bucket.queuedReportIds.has(id)) {
              matchesTarget = true;
              break;
            }
          }
          if (!matchesTarget) continue;
          matchedAny = true;
          let liveCount = 0;
          for (const itemIds of liveItemIdSets) {
            for (const id of itemIds) {
              if (bucket.queuedReportIds.has(id)) {
                liveCount += 1;
                break;
              }
            }
          }
          if (!isDelivered && liveCount <= 1) {
            isLastForAny = true;
          }
        } else {
          if (!bucket.queuedReportIds.has(queuedMessageId)) continue;
          matchedAny = true;
          if (!isDelivered && bucket.queuedReportIds.size <= 1) {
            isLastForAny = true;
          }
        }
      }
      if (isLastForAny) return 'last';
      if (matchedAny) return 'covered';
    }
    const state = autoBridge.get(sessionId);
    if (state) {
      const runtime = deps.getLiveSession(sessionId);
      const turnMismatch = Boolean(
        state.productTerminal && (
          state.productTerminal.runtime !== runtime
          || state.productTerminal.turnGeneration !== runtime?.getTurnGeneration?.()
        ),
      );
      if (!turnMismatch) {
        if (!state.queuedReportIds.has(queuedMessageId)) return 'other-assignment';
        return state.deliveredReports > 0 || state.queuedReportIds.size > 1 ? 'covered' : 'last';
      }
    }
    if (peerBuckets && peerBuckets.size > 0) {
      for (const bucket of peerBuckets.values()) {
        if (bucket.deliveredReports > 0) return 'other-assignment';
        if (liveItemIdSets) {
          for (const itemIds of liveItemIdSets) {
            for (const id of itemIds) {
              if (bucket.queuedReportIds.has(id)) return 'other-assignment';
            }
          }
        } else if (bucket.queuedReportIds.size > 0) {
          return 'other-assignment';
        }
      }
    }
    return 'untracked';
  }

  function getActivePeerCollabHub() {
    const hub = deps.getPeerCollabHub?.() ?? null;
    return hub?.isEnabled() ? hub : null;
  }

  function hashAutoBridgeId(prefix: string, seed: string): string {
    const digest = createHash('sha256').update(seed).digest('hex').slice(0, 20);
    return `${prefix}:${digest}`;
  }

  function markPeerLeadReportUncertain(sessionId: string, assignmentId: string): void {
    let set = peerLeadReportUncertain.get(sessionId);
    if (!set) {
      set = new Set();
      peerLeadReportUncertain.set(sessionId, set);
    }
    set.add(assignmentId);
  }

  function isPeerLeadReportUncertain(sessionId: string, assignmentId: string): boolean {
    return peerLeadReportUncertain.get(sessionId)?.has(assignmentId) === true;
  }

  async function persistLeadAssignmentSettlement(
    peerHub: Pick<OrcaPeerCollabHub, 'recordLeadAssignmentSettlement'> | null,
    sessionId: string,
    assignmentId: string,
    settlement?: OrcaLeadAssignmentSettlementState | null,
    onlyIfCurrent?: OrcaLeadAssignmentSettlementState,
    reportCoverage?: OrcaLeadAssignmentReportCoverage,
    removeQueuedReportIds?: readonly string[],
  ): Promise<OrcaLeadAssignmentSettlementState | null | undefined> {
    if (!peerHub?.recordLeadAssignmentSettlement) return undefined;
    try {
      return await peerHub.recordLeadAssignmentSettlement({
        sessionId,
        assignmentId,
        ...(settlement !== undefined ? { settlement } : {}),
        ...(onlyIfCurrent ? { onlyIfCurrent } : {}),
        ...(reportCoverage ? { reportCoverage } : {}),
        ...(removeQueuedReportIds?.length ? { removeQueuedReportIds } : {}),
      });
    } catch (err) {
      deps.log.warn('orca lead assignment settlement persistence failed', {
        sessionId,
        assignmentId,
        err: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  function dropPeerLeadAssignment(sessionId: string, assignmentId: string): string | null {
    let droppedOpenLeadSessionId: string | null = null;
    const map = peerLeadAssignments.get(sessionId);
    if (map) {
      const removed = map.get(assignmentId);
      if (removed && (removed.status === 'active' || removed.status === 'waiting_peer')) {
        droppedOpenLeadSessionId = removed.leadSessionId;
      }
      map.delete(assignmentId);
      if (map.size === 0) peerLeadAssignments.delete(sessionId);
    }
    const uncertainSet = peerLeadReportUncertain.get(sessionId);
    if (uncertainSet) {
      uncertainSet.delete(assignmentId);
      if (uncertainSet.size === 0) peerLeadReportUncertain.delete(sessionId);
    }
    const errSet = peerLeadErrorSettled.get(sessionId);
    if (errSet) {
      errSet.delete(assignmentId);
      if (errSet.size === 0) peerLeadErrorSettled.delete(sessionId);
    }
    const reservedSet = peerLeadReportReserved.get(sessionId);
    if (reservedSet) {
      reservedSet.delete(assignmentId);
      if (reservedSet.size === 0) peerLeadReportReserved.delete(sessionId);
    }
    const coverageMap = peerReportCoverage.get(sessionId);
    if (coverageMap) {
      coverageMap.delete(assignmentId);
      if (coverageMap.size === 0) peerReportCoverage.delete(sessionId);
    }
    return droppedOpenLeadSessionId;
  }

  function ensurePeerLeadAssignment(
    sessionId: string,
    input: { assignmentId: string; workerId: string; leadSessionId: string },
  ): PeerLeadAssignmentSnapshot {
    let map = peerLeadAssignments.get(sessionId);
    if (!map) {
      map = new Map();
      peerLeadAssignments.set(sessionId, map);
    }
    const existing = map.get(input.assignmentId);
    if (existing) return existing;
    const created: PeerLeadAssignmentSnapshot = {
      assignmentId: input.assignmentId,
      workerId: input.workerId,
      leadSessionId: input.leadSessionId,
      status: 'active',
    };
    map.set(input.assignmentId, created);
    return created;
  }

  function hasOpenPeerLeadAssignmentForWorker(sessionId: string): boolean {
    if (!getActivePeerCollabHub()) return false;
    const map = peerLeadAssignments.get(sessionId);
    if (!map) return false;
    for (const rec of map.values()) {
      if (rec.status === 'active' || rec.status === 'waiting_peer') return true;
    }
    return false;
  }

  function hasOpenPeerLeadAssignmentForLead(leadSessionId: string): boolean {
    if (!getActivePeerCollabHub()) return false;
    for (const map of peerLeadAssignments.values()) {
      for (const rec of map.values()) {
        if (rec.leadSessionId === leadSessionId && (rec.status === 'active' || rec.status === 'waiting_peer')) {
          return true;
        }
      }
    }
    return false;
  }
  const queueControl = createSessionQueueControlService({
    getSnapshot: deps.getSessionQueueSnapshot,
    replaceQueuedMessage: deps.replaceQueuedMessage,
    removeQueuedMessage: deps.removeQueuedMessage,
    steerQueuedMessage: deps.steerStoredQueuedMessage,
    moveQueuedMessage: deps.moveQueuedMessage,
    holdQueuedMessage: deps.holdQueuedMessage,
    releaseQueueHold: deps.releaseQueueHold,
  });
  const workerTransitionTails = new Map<string, Promise<void>>();
  const workerIdentityTails = new Map<string, Promise<void>>();
  const activeWorkerDispatches = new Map<string, number>();
  type ProvisionalDispatchSettlement =
    | { outcome: 'committed' }
    | {
        outcome: 'rolled-back';
        manualInterrupt: OrcaManualInterruptSnapshot | null;
      };
  interface ProvisionalDispatchState {
    currentPending: AutoBridgeState;
    previousPendingIdentity: AutoBridgeState | null;
    previousProvisional?: ProvisionalDispatchState;
    previousManualInterrupt: OrcaManualInterruptSnapshot | null;
    settlement: Promise<ProvisionalDispatchSettlement>;
    resolveSettlement: (settlement: ProvisionalDispatchSettlement) => void;
  }
  const provisionalDispatches = new Map<string, ProvisionalDispatchState>();
  function findProvisionalPrevious(sessionId: string, identity: object | null): ProvisionalDispatchState | undefined {
    for (let provisional = provisionalDispatches.get(sessionId); provisional; provisional = provisional.previousProvisional) {
      if (provisional.previousPendingIdentity === identity) return provisional;
    }
    return undefined;
  }
  const deferredDoneAcknowledgements = new Map<string, { assertDeliveryCurrent?: () => Promise<void>; writer?: WorkerLifecycleWriter }>();
  const deferDoneAcknowledgement = (workerId: string, assertDeliveryCurrent?: () => Promise<void>, writer?: WorkerLifecycleWriter) => {
    if (!deferredDoneAcknowledgements.has(workerId) || deferredDoneAcknowledgements.get(workerId)?.assertDeliveryCurrent) {
      deferredDoneAcknowledgements.set(workerId, { assertDeliveryCurrent, writer });
    }
  };

  const captureDeferredAuthority = async (
    leadSessionId: string,
    opts?: IdleWorkerOptions,
  ): Promise<(() => Promise<void>) | undefined> => {
    if (!opts?.assertCurrent && !opts?.assertDeliveryCurrent) return undefined;
    const delivery = opts.assertDeliveryCurrent
      ?? await deps.captureDeliveryAuthority?.(leadSessionId).catch(() => undefined)
      ?? opts.assertCurrent;
    if (!opts.writer) return delivery;
    const writer = opts.writer;
    return async () => { writer.write(); await delivery?.(); writer.write(); };
  };

  async function withWorkerTransition<T>(
    workerId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = workerTransitionTails.get(workerId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    workerTransitionTails.set(workerId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (workerTransitionTails.get(workerId) === current) {
        workerTransitionTails.delete(workerId);
      }
    }
  }

  async function reserveWorkerDispatch(workerId: string): Promise<void> {
    await withWorkerTransition(workerId, async () => {
      activeWorkerDispatches.set(workerId, (activeWorkerDispatches.get(workerId) ?? 0) + 1);
    });
  }

  async function releaseWorkerDispatch(workerId: string): Promise<void> {
    await withWorkerTransition(workerId, async () => {
      const remaining = (activeWorkerDispatches.get(workerId) ?? 1) - 1;
      if (remaining > 0) activeWorkerDispatches.set(workerId, remaining);
      else activeWorkerDispatches.delete(workerId);
    });
  }

  function setPending(
    sessionId: string,
    input: { workerId: string; leadSessionId: string },
  ): AutoBridgeState {
    const state: AutoBridgeState = {
      pending: true,
      deliveredReports: 0,
      queuedReportIds: new Set(),
      reportsInFlight: new Set(),
      terminalObserved: false,
      ready: false,
      inFlight: false,
      workerId: input.workerId,
      leadSessionId: input.leadSessionId,
      capturedText: '',
      retryAfterRejectedDelivery: false,
    };
    autoBridge.set(sessionId, state);
    return state;
  }

  function hasPendingWorkerReports(leadSessionId: string): boolean {
    for (const state of autoBridge.values()) {
      if (state.pending && state.leadSessionId === leadSessionId) return true;
    }
    if (hasOpenPeerLeadAssignmentForLead(leadSessionId)) return true;
    return false;
  }

  function collectOpenPeerLeadSessionIds(sessionId: string): Set<string> {
    const leads = new Set<string>();
    if (!getActivePeerCollabHub()) return leads;
    const map = peerLeadAssignments.get(sessionId);
    if (!map) return leads;
    for (const rec of map.values()) {
      if (rec.status === 'active' || rec.status === 'waiting_peer') {
        leads.add(rec.leadSessionId);
      }
    }
    return leads;
  }

  function clearPeerRuntimeState(sessionId: string): Set<string> {
    const openLeads = collectOpenPeerLeadSessionIds(sessionId);
    peerLeadAssignments.delete(sessionId);
    peerLeadReportUncertain.delete(sessionId);
    peerLeadErrorSettled.delete(sessionId);
    peerLeadReportReserved.delete(sessionId);
    peerReportCoverage.delete(sessionId);
    peerForgottenReportAssignments.delete(sessionId);
    peerBridgedTurns.delete(sessionId);
    peerUnresolvedExplicitReports.delete(sessionId);
    peerCapturedText.delete(sessionId);
    return openLeads;
  }

  function notifyLeadWorkerReportsSettledIfIdle(leadSessionId: string): void {
    if (hasPendingWorkerReports(leadSessionId)) return;
    try {
      deps.onLeadWorkerReportsSettled?.(leadSessionId);
    } catch (err) {
      deps.log.warn('orca lead report settle listener failed', {
        leadSessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function settlePendingReport(state: AutoBridgeState): void {
    if (!state.pending) return;
    state.pending = false;
    state.deferred = undefined;
    state.retryAfterRejectedDelivery = false;
    notifyLeadWorkerReportsSettledIfIdle(state.leadSessionId);
  }

  function deletePendingReport(sessionId: string, fallbackLeadSessionId?: string): void {
    const removed = autoBridge.get(sessionId);
    if (removed) {
      autoBridge.delete(sessionId);
      if (removed.pending) {
        removed.pending = false;
        removed.deferred = undefined;
        removed.retryAfterRejectedDelivery = false;
        notifyLeadWorkerReportsSettledIfIdle(removed.leadSessionId);
        if (fallbackLeadSessionId && fallbackLeadSessionId !== removed.leadSessionId) {
          notifyLeadWorkerReportsSettledIfIdle(fallbackLeadSessionId);
        }
        return;
      }
    }
    if (fallbackLeadSessionId) {
      notifyLeadWorkerReportsSettledIfIdle(fallbackLeadSessionId);
    }
  }

  function settlePeerPendingReport(sessionId: string, fallbackLeadSessionId?: string): void {
    const current = autoBridge.get(sessionId);
    if (current) {
      const previousLead = current.leadSessionId;
      const wasPending = current.pending;
      if (wasPending) {
        settlePendingReport(current);
      }
      if (current.queuedReportIds.size === 0 && current.reportsInFlight.size === 0) {
        autoBridge.delete(sessionId);
      }
      if (fallbackLeadSessionId && (!wasPending || fallbackLeadSessionId !== previousLead)) {
        notifyLeadWorkerReportsSettledIfIdle(fallbackLeadSessionId);
      }
      return;
    }
    if (fallbackLeadSessionId) {
      notifyLeadWorkerReportsSettledIfIdle(fallbackLeadSessionId);
    }
  }

  async function persistAbandonedPeerAssignments(sessionId: string): Promise<void> {
    const map = peerLeadAssignments.get(sessionId);
    const peerHub = getActivePeerCollabHub();
    if (!map || !peerHub?.recordLeadAssignmentSettlement) return;
    const openIds = [...map.values()]
      .filter((rec) => rec.status === 'active' || rec.status === 'waiting_peer')
      .map((rec) => rec.assignmentId);
    for (const assignmentId of openIds) {
      await persistLeadAssignmentSettlement(peerHub, sessionId, assignmentId, 'settled');
    }
  }

  function clearRuntimeState(sessionId: string): void {
    const affectedLeads = clearPeerRuntimeState(sessionId);
    const removed = autoBridge.get(sessionId);
    if (removed) {
      autoBridge.delete(sessionId);
      if (removed.pending) {
        removed.pending = false;
        removed.deferred = undefined;
        removed.retryAfterRejectedDelivery = false;
        affectedLeads.add(removed.leadSessionId);
      }
    }
    deps.clearManualInterrupt(sessionId);
    const provisional = provisionalDispatches.get(sessionId);
    if (provisional) {
      provisionalDispatches.delete(sessionId);
      for (let entry: ProvisionalDispatchState | undefined = provisional; entry; entry = entry.previousProvisional) {
        entry.resolveSettlement({ outcome: 'committed' });
      }
    }
    for (const leadSessionId of affectedLeads) {
      notifyLeadWorkerReportsSettledIfIdle(leadSessionId);
    }
  }

  function rollbackPending(
    sessionId: string,
    current: AutoBridgeState,
    previous: AutoBridgeState | undefined,
  ): boolean {
    if (autoBridge.get(sessionId) !== current) return false;
    if (previous) {
      autoBridge.set(sessionId, previous);
      settlePendingReport(current);
    } else {
      deletePendingReport(sessionId);
    }
    return true;
  }

  async function markPendingReady(sessionId: string, current: AutoBridgeState): Promise<void> {
    if (autoBridge.get(sessionId) !== current) return;
    current.ready = true;
    const deferred = current.deferred;
    current.deferred = undefined;
    if (deferred) await bridgeWorkerCompletion(sessionId, deferred, current);
  }

  async function bridgeWorkerCompletion(
    sessionId: string,
    turn: {
      status: 'done' | 'error';
      finalText: string;
      diagnostic?: string;
      sourceMessageClientId?: string;
      remoteReport?: WorkerTerminalTurnParams['remoteReport'];
    },
    state: AutoBridgeState | undefined,
  ): Promise<'accepted' | 'deferred' | 'rejected' | 'skipped'> {
    if (!state) return 'skipped';
    for (;;) {
      while (state.reportsInFlight.size) await Promise.all([...state.reportsInFlight]);
      const decision = await withWorkerTransition(state.workerId, async () => {
        if (autoBridge.get(sessionId) !== state || !state.pending) return 'skipped' as const;
        if (state.reportsInFlight.size) return 'wait' as const;
        if (!state.ready) {
          state.deferred = turn;
          return 'deferred' as const;
        }
        if (state.inFlight) return 'skipped' as const;
        state.inFlight = true;
        state.retryAfterRejectedDelivery = false;
        return 'send' as const;
      });
      if (decision === 'wait') continue;
      if (decision !== 'send') return decision;
      break;
    }
    const finalText = turn.finalText.trim() || state.capturedText.trim()
      || turn.diagnostic?.trim() || '(no output captured)';
    const report = turn.status === 'error'
      ? `${ORCA_AUTO_BRIDGE_FAILURE_HEADER}\n\n${finalText}\n\n${buildWorkerFailureRecoveryNote(sessionId)}`
      : `[Auto-bridged: worker 已完成，系统自动回传结果]\n\n${finalText}`;
    let accepted = false;
    let deliveryUnknown = false;
    try {
      const delivery = turn.sourceMessageClientId
        ? await deps.sendAutoBridgeToLead(
            state.leadSessionId,
            report,
            state.workerId,
            turn.remoteReport,
            undefined,
            turn.sourceMessageClientId,
          )
        : turn.remoteReport
          ? await deps.sendAutoBridgeToLead(state.leadSessionId, report, state.workerId, turn.remoteReport)
          : await deps.sendAutoBridgeToLead(state.leadSessionId, report, state.workerId);
      accepted = delivery.accepted;
      deliveryUnknown = delivery.deliveryUnknown === true;
    } catch (err) {
      deps.log.warn('orca auto-bridge failed', {
        sessionId, err: err instanceof Error ? err.message : String(err),
      });
    }
    return withWorkerTransition(state.workerId, async () => {
      if (autoBridge.get(sessionId) !== state) return 'skipped';
      state.inFlight = false;
      if (accepted || deliveryUnknown || !state.pending) {
        deletePendingReport(sessionId);
        return accepted ? 'accepted' : 'skipped';
      }
      state.retryAfterRejectedDelivery = true;
      return 'rejected';
    });
  }

  async function listQueuedFailureNotices(
    leadSessionId: string,
    workerSessionId: string,
  ): Promise<AgentInputQueuedMessage[]> {
    const snapshot = await deps.getSessionQueueSnapshot(leadSessionId);
    if ('errorCode' in snapshot) throw new Error(snapshot.message);
    const busy = new Set([...snapshot.consumingClientIds, ...snapshot.steeringClientIds]);
    return snapshot.pendingQueue.filter((item) =>
      !busy.has(item.clientId)
      && isOrcaCollaborationMessage(item)
      && item.origin.senderSessionId === workerSessionId
      && (item.origin.displayText ?? '').startsWith(ORCA_AUTO_BRIDGE_FAILURE_HEADER));
  }

  async function withdrawQueuedFailureNotices(
    leadSessionId: string,
    workerSessionId: string,
    only?: readonly AgentInputQueuedMessage[],
    assertWriter?: () => void,
  ): Promise<WithdrawnFailureNotice[]> {
    try {
      const candidates = only ?? await listQueuedFailureNotices(leadSessionId, workerSessionId);
      const withdrawn: WithdrawnFailureNotice[] = [];
      for (const item of candidates) {
        assertWriter?.();
        if (!deps.removeQueuedMessage(leadSessionId, item.clientId, item)) continue;
        withdrawn.push({
          queuedMessageId: item.clientId,
          text: ((item.origin?.kind === 'orca' ? item.origin.displayText : undefined) ?? item.text)
            .slice(0, MAX_WITHDRAWN_FAILURE_NOTICE_TEXT),
        });
      }
      if (withdrawn.length > 0) {
        deps.log.info('orca withdrew superseded worker failure notices', {
          leadSessionId, workerSessionId, count: withdrawn.length,
        });
      }
      return withdrawn;
    } catch (err) {
      deps.log.warn('orca failed to withdraw superseded worker failure notices', {
        leadSessionId, workerSessionId, err: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  function captureWorkerTerminalTurn(
    sessionId: string,
    opts?: CaptureWorkerTerminalTurnOptions,
  ): WorkerTerminalTurnCapture {
    const runtime = deps.getLiveSession(sessionId);
    const deliveredTurn =
      opts?.deliveredTurn !== undefined
        ? opts.deliveredTurn
        : (deps.getActiveTurnDeliveredInputs?.(sessionId, {
            ...(opts?.vendorTurnGeneration !== undefined
              ? { vendorTurnGeneration: opts.vendorTurnGeneration }
              : {}),
            ...(opts?.sessionInstanceId !== undefined
              ? { sessionInstanceId: opts.sessionInstanceId }
              : {}),
          }) ?? null);
    const activeClientId =
      resolvePrimaryLeadAssignmentClientId(deliveredTurn)
      ?? (deps.getActiveInputClientId?.(sessionId, opts?.vendorTurnGeneration)?.trim() || undefined);
    return {
      sessionId,
      manualInterrupt: deps.getManualInterrupt(sessionId),
      autoBridgeIdentity: autoBridge.get(sessionId) ?? null,
      ...(runtime?.getTurnGeneration ? { runtime, turnGeneration: runtime.getTurnGeneration() } : {}),
      ...(activeClientId ? { sourceMessageClientId: activeClientId } : {}),
      ...(deliveredTurn ? { deliveredTurn } : {}),
    };
  }

  function noteWorkerProductTerminal(capture: WorkerTerminalTurnCapture | undefined): void {
    if (!capture?.runtime) return;
    const current = autoBridge.get(capture.sessionId);
    const previous = findProvisionalPrevious(capture.sessionId, capture.autoBridgeIdentity)?.previousPendingIdentity;
    const state = current === capture.autoBridgeIdentity ? current
      : previous === capture.autoBridgeIdentity ? previous : undefined;
    if (!state) return;
    state.productTerminal ??= { runtime: capture.runtime, turnGeneration: capture.turnGeneration };
  }

  function uniqueWorkers(workers: OrcaWorkerRecordSnapshot[]): OrcaWorkerRecordSnapshot[] {
    const byId = new Map<string, OrcaWorkerRecordSnapshot>();
    for (const worker of workers) {
      byId.set(worker.id, worker);
    }
    return [...byId.values()];
  }

  async function resolveWorkerRef(
    callerLeadSessionId: string,
    ref: string,
  ): Promise<
    | {
        ok: true;
        link: OrcaWorkerLinkSnapshot;
        worker: OrcaWorkerRecordSnapshot;
      }
    | {
        ok: false;
        errorCode: 'NOT_FOUND' | 'INTERNAL';
        message: string;
      }
  > {
    const workers = await deps.listWorkersByLead(callerLeadSessionId);
    const matches = uniqueWorkers([
      ...workers.filter((worker) => worker.id === ref),
      ...workers.filter((worker) => worker.sessionId === ref),
    ]);
    if (matches.length === 0) {
      return { ok: false, errorCode: 'NOT_FOUND', message: `worker ${ref} not found` };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: `worker reference ${ref} matched multiple workers`,
      };
    }
    const worker = matches[0]!;
    return {
      ok: true,
      worker,
      link: {
        workerId: worker.id,
        teamId: worker.teamId,
        workerSessionId: worker.sessionId,
        leadSessionId: worker.leadSessionId,
      },
    };
  }

  function workerRefFailureForControl(
    ref: string,
    found: Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: false }>,
  ): Extract<OrcaOkResult, { ok: false }> {
    if (found.errorCode === 'NOT_FOUND') {
      return { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${ref} not found` };
    }
    return { ok: false, errorCode: found.errorCode, message: found.message };
  }

  async function rollbackAcceptedDispatchState(params: {
    sessionId: string;
    worker: OrcaWorkerRecordSnapshot;
    previousStatus: OrcaWorkerStatus;
    currentPending: AutoBridgeState | undefined;
    previousPending: AutoBridgeState | undefined;
    previousManualInterrupt: OrcaManualInterruptSnapshot | null;
  }): Promise<boolean> {
    if (!params.currentPending) return false;
    const didRollbackPending = rollbackPending(
      params.sessionId,
      params.currentPending,
      params.previousPending,
    );
    if (!didRollbackPending) return false;

    if (deps.getManualInterrupt(params.sessionId) === null && params.previousManualInterrupt) {
      deps.restoreManualInterrupt(params.sessionId, params.previousManualInterrupt);
    }

    const workers = await deps.listWorkersByLead(params.worker.leadSessionId);
    const currentWorker = workers.find((worker) => worker.id === params.worker.id);
    if (currentWorker?.status !== 'running') return true;

    await deps.updateWorkerStatus(params.worker.id, params.previousStatus);
    deps.broadcastOrcaWorkerChanged(params.worker.leadSessionId);
    return true;
  }

  function dispatchFailureFromThrown(
    err: unknown,
    meta: DispatchWorkerTaskParams['dispatchMeta'],
  ): CollabDispatchFailureOutcome {
    return {
      ...createHostSendFailure('SEND_FAILED', err instanceof Error ? err.message : String(err)),
      source: meta.source,
      context: meta.context,
    };
  }

  function sendToWorkerFailureFromDispatchOutcome(
    outcome: CollabDispatchFailureOutcome,
  ): Extract<SendToWorkerResult, { ok: false }> {
    if (outcome.kind === 'host-send') {
      const errorCode: SendToWorkerFailureCode = (() => {
        switch (outcome.code) {
          case 'DELIVERY_UNKNOWN':
            return 'DELIVERY_UNKNOWN';
          case 'SESSION_NOT_FOUND':
            return 'NOT_FOUND';
          case 'SESSION_RUNNING':
          case 'CREDENTIAL_SWITCH_BUSY':
            return 'BUSY';
          case 'WORKDIR_MISSING':
          case 'LAZY_CREATE_FAILED':
          case 'REHYDRATE_FAILED':
          case 'HOST_NOT_READY':
          case 'SEND_FAILED':
          case 'PLUGIN_TURN_SKIPPED':
          case 'PLUGIN_TURN_BLOCKED':
            return 'AGENT_NOT_READY';
        }
      })();
      const hint = errorCode === 'AGENT_NOT_READY' ? workerRouteFailureHint(outcome.message) : null;
      return {
        ok: false,
        errorCode,
        message: hint ? `${hint}\n${outcome.message}` : outcome.message,
      };
    }
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: outcome.message,
    };
  }

  async function dispatchWorkerTask(
    params: DispatchWorkerTaskParams,
    assertCurrent?: () => Promise<void>,
  ): Promise<DispatchWorkerTaskResult> {
    const link = await deps.getWorkerLinkBySessionId(params.targetSessionId);
    if (!link) {
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SESSION_NOT_FOUND',
            `worker session ${params.targetSessionId} not found in orca_workers`,
          ),
          source: params.dispatchMeta.source,
          context: params.dispatchMeta.context,
        },
      };
    }

    const workers = await deps.listWorkersByLead(link.leadSessionId);
    const target = workers.find((worker) => worker.sessionId === params.targetSessionId);
    if (!target) {
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SESSION_NOT_FOUND',
            `worker session ${params.targetSessionId} not found`,
          ),
          source: params.dispatchMeta.source,
          context: params.dispatchMeta.context,
        },
      };
    }

    const execution = await dispatchResolvedWorker({
      resolved: { worker: target, link },
      message: params.message,
      mode: 'normal',
      ...(params.initialTaskClientId ? { initialTaskClientId: params.initialTaskClientId } : {}),
      ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
      ...(params.hostContinuation ? { hostContinuation: params.hostContinuation } : {}),
      dispatchMeta: params.dispatchMeta,
      assertCurrent,
      initialTask: true,
      assertDeliveryCurrent: await deps.captureDeliveryAuthority?.(link.leadSessionId, params.hostContinuation ? true : undefined),
    });
    return mapNormalDispatchResult(target, execution);
  }

  type ResolvedWorker = Pick<
    Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: true }>,
    'worker' | 'link'
  >;

  interface ResolvedWorkerDispatchExecution {
    result: DispatchWorkerMessageResult;
    wasLiveBeforeDispatch: boolean;
    stopResult?: {
      stopOutcome: WorkerInterruptStopOutcome;
      queuePaused: boolean;
    };
  }

  function mapNormalDispatchResult(
    target: OrcaWorkerRecordSnapshot,
    execution: ResolvedWorkerDispatchExecution,
  ): DispatchWorkerTaskResult {
    const { result } = execution;
    if (!result.ok) {
      return { dispatched: false, dispatchOutcome: result.dispatchOutcome };
    }
    if (result.mode === 'queued') {
      return {
        dispatched: false,
        queued: true,
        dispatchOutcome: result.dispatchOutcome as CollabDispatchQueuedOutcome,
        agentKind: target.session.agentKind,
        wakeKind: 'queued',
        targetTitle: result.targetTitle ?? target.session.title,
        targetLastUserSendAt: result.targetLastUserSendAt,
        queuedMessageId: result.clientId,
        ...(result.steerFallbackReason ? { steerFallbackReason: result.steerFallbackReason } : {}),
      };
    }
    return {
      dispatched: true,
      dispatchOutcome: result.dispatchOutcome as CollabDispatchSuccessOutcome,
      agentKind: result.agentKind ?? target.session.agentKind,
      wakeKind:
        result.mode === 'steered'
          ? 'steered'
          : execution.wasLiveBeforeDispatch ? 'already-active' : 'resumed',
      targetTitle: result.targetTitle ?? target.session.title,
      targetLastUserSendAt: result.targetLastUserSendAt,
    };
  }

  function createWorkerDispatchAcceptance(
    target: OrcaWorkerRecordSnapshot,
    link: OrcaWorkerLinkSnapshot,
    assertAcceptedCurrent?: () => Promise<void>,
  ): {
    onAccepted: () => Promise<void>;
    rollbackAccepted: () => Promise<void>;
    commitAccepted: () => Promise<void>;
  } {
    let acceptedSnapshot:
      | {
          previousStatus: OrcaWorkerStatus;
          previousPending: AutoBridgeState | undefined;
          previousManualInterrupt: OrcaManualInterruptSnapshot | null;
        }
      | undefined;
    let currentPending: AutoBridgeState | undefined;
    let currentProvisional: ProvisionalDispatchState | undefined;
    const rollbackAccepted = async (): Promise<void> => {
      if (!acceptedSnapshot) return;
      const snapshot = acceptedSnapshot;
      let settled: ProvisionalDispatchState | undefined;
      let settlement: ProvisionalDispatchSettlement = { outcome: 'committed' };
      try {
        await withWorkerTransition(target.id, async () => {
          const ownsRollback =
            currentPending !== undefined &&
            autoBridge.get(target.sessionId) === currentPending;
          try {
            await rollbackAcceptedDispatchState({
              sessionId: target.sessionId,
              worker: target,
              previousStatus: snapshot.previousStatus,
              currentPending,
              previousPending: snapshot.previousPending,
              previousManualInterrupt: snapshot.previousManualInterrupt,
            });
          } finally {
            if (
              currentProvisional &&
              provisionalDispatches.get(target.sessionId) === currentProvisional
            ) {
              if (currentProvisional.previousProvisional && ownsRollback) {
                provisionalDispatches.set(target.sessionId, currentProvisional.previousProvisional);
              } else {
                provisionalDispatches.delete(target.sessionId);
              }
              settled = currentProvisional;
              settlement = ownsRollback
                ? {
                    outcome: 'rolled-back',
                    manualInterrupt: deps.getManualInterrupt(target.sessionId),
                  }
                : { outcome: 'committed' };
            }
          }
        });
      } finally {
        (settled ?? currentProvisional)?.resolveSettlement(settlement);
        acceptedSnapshot = undefined;
        currentProvisional = undefined;
      }
    };
    const commitAccepted = async (): Promise<void> => {
      let settled: ProvisionalDispatchState | undefined;
      await withWorkerTransition(target.id, async () => {
        if (
          currentProvisional &&
          provisionalDispatches.get(target.sessionId) === currentProvisional
        ) {
          provisionalDispatches.delete(target.sessionId);
          settled = currentProvisional;
        }
      });
      (settled ?? currentProvisional)?.resolveSettlement({ outcome: 'committed' });
      acceptedSnapshot = undefined;
      currentProvisional = undefined;
    };
    const onAccepted = async (): Promise<void> => {
      try {
        await assertAcceptedCurrent?.();
        await withWorkerTransition(target.id, async () => {
          const currentWorkers = await deps.listWorkersByLead(link.leadSessionId);
          const currentWorker = currentWorkers.find((worker) => worker.id === target.id);
          if (!currentWorker) throw new Error('worker no longer belongs to an active team');
          acceptedSnapshot = {
            previousStatus: currentWorker.status,
            previousPending: autoBridge.get(target.sessionId),
            previousManualInterrupt: deps.getManualInterrupt(target.sessionId),
          };
          deps.clearManualInterrupt(target.sessionId);
          currentPending = setPending(target.sessionId, {
            workerId: target.id,
            leadSessionId: link.leadSessionId,
          });
          let resolveSettlement!: (settlement: ProvisionalDispatchSettlement) => void;
          const settlement = new Promise<ProvisionalDispatchSettlement>((resolve) => {
            resolveSettlement = resolve;
          });
          currentProvisional = {
            currentPending,
            previousPendingIdentity: acceptedSnapshot.previousPending ?? null,
            previousProvisional: provisionalDispatches.get(target.sessionId),
            previousManualInterrupt: acceptedSnapshot.previousManualInterrupt,
            settlement,
            resolveSettlement,
          };
          provisionalDispatches.set(target.sessionId, currentProvisional);
          await deps.updateWorkerStatus(target.id, 'running');
          deps.broadcastOrcaWorkerChanged(link.leadSessionId);
        });
        if (currentPending) await markPendingReady(target.sessionId, currentPending);
        await assertAcceptedCurrent?.();
      } catch (err) {
        try {
          await rollbackAccepted();
        } catch (rollbackErr) {
          deps.log.warn('orca accepted lifecycle rollback failed', {
            workerId: target.id,
            err: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          });
        }
        throw new AcceptedCallbackDispatchCancelled(
          `Orca worker accepted lifecycle failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
    return { onAccepted, rollbackAccepted, commitAccepted };
  }

  async function dispatchResolvedWorker(params: {
    resolved: ResolvedWorker;
    message: string;
    mode: 'normal' | 'interrupt';
    initialTask?: boolean;
    initialTaskClientId?: string;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
    hostContinuation?: DispatchWorkerTaskParams['hostContinuation'];
    dispatchMeta: DispatchWorkerTaskParams['dispatchMeta'];
    assertCurrent?: () => Promise<void>;
    assertDeliveryCurrent?: () => Promise<void>;
  }): Promise<ResolvedWorkerDispatchExecution> {
    const { worker: target, link } = params.resolved;
    await reserveWorkerDispatch(target.id);
    try {
      let stopPromise: ReturnType<OrcaTeamServiceDeps['requestWorkerInterrupt']> | undefined;
      const {
        onAccepted,
        rollbackAccepted,
        commitAccepted,
      } = createWorkerDispatchAcceptance(target, link, params.assertDeliveryCurrent ?? params.assertCurrent);

      const wasLiveBeforeDispatch = deps.getLiveSession(target.sessionId) !== null;
      const leadRuntime = deps.getLiveSession(link.leadSessionId);
      const dispatchTurnGeneration = leadRuntime?.getTurnGeneration?.() ?? 0;
      let result: DispatchWorkerMessageResult;
      try {
        await params.assertCurrent?.();
        if (params.mode === 'normal') {
          if (!params.hostContinuation && !wasLiveBeforeDispatch && !deps.hasPendingAgentSwitch?.(target.sessionId)) {
            await deps.resumeWorkerSession(target, link);
          }
          await params.assertCurrent?.();
          result = await deps.dispatchWorkerMessage({
            targetSessionId: target.sessionId,
            message: params.message,
            workerId: link.workerId,
            ...(params.initialTaskClientId ? { initialTaskClientId: params.initialTaskClientId } : {}),
            ...(params.initialTask ? { initialTask: true } : {}),
            ...(params.delivery ? { delivery: params.delivery } : {}),
            ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
            ...(params.hostContinuation ? { hostContinuation: params.hostContinuation } : {}),
            dispatchMeta: params.dispatchMeta,
            onAccepted,
            onAcceptedRollback: rollbackAccepted,
            onAcceptedCommit: commitAccepted,
          });
        } else {
          result = await deps.reserveWorkerMessage({
            targetSessionId: target.sessionId,
            message: params.message,
            workerId: target.id,
            dispatchMeta: params.dispatchMeta,
            beforeReserve: params.assertCurrent,
            onReserved: () => {
              try {
                stopPromise = deps.requestWorkerInterrupt(target.sessionId);
              } catch (err) {
                stopPromise = Promise.reject(err);
              }
              return stopPromise.then(() => undefined, () => undefined);
            },
            onAccepted,
            onAcceptedRollback: rollbackAccepted,
            onAcceptedCommit: commitAccepted,
          });
        }
      } catch (err) {
        await rollbackAccepted();
        return {
          result: {
            ok: false,
            dispatchOutcome: dispatchFailureFromThrown(err, params.dispatchMeta),
          },
          wasLiveBeforeDispatch,
        };
      }

      if (!result.ok) {
        if (!(result.dispatchOutcome.kind === 'host-send' && result.dispatchOutcome.code === 'DELIVERY_UNKNOWN')) {
          await rollbackAccepted();
        }
        return { result, wasLiveBeforeDispatch };
      }
      const workerLabel = target.label ?? target.role ?? target.id;
      const delivery = result.mode === 'queued' ? 'queued' : 'direct';
      noteLeadDispatchFact(link.leadSessionId, {
        dispatchId: result.clientId,
        turnGeneration: dispatchTurnGeneration,
        workerId: target.id,
        workerLabel,
        delivery,
        ...(delivery === 'queued' ? { queuedMessageId: result.clientId } : {}),
        ...(leadRuntime ? { instanceToken: sessionInstanceToken(leadRuntime) } : {}),
        at: Date.now(),
      });
      if (result.mode === 'dispatched') {
        await commitAccepted();
      }
      if (getActivePeerCollabHub() && result.clientId && result.mode !== 'steered') {
        ensurePeerLeadAssignment(target.sessionId, {
          assignmentId: result.clientId,
          workerId: target.id,
          leadSessionId: link.leadSessionId,
        });
      }
      if (params.mode === 'normal') return { result, wasLiveBeforeDispatch };

      let stopResult: ResolvedWorkerDispatchExecution['stopResult'];
      try {
        stopResult = stopPromise
          ? await stopPromise
          : {
              stopOutcome: 'unconfirmed',
              queuePaused: deps.getWorkerQueuePaused(target.sessionId),
            };
      } catch (err) {
        deps.log.warn('orca lead interrupt stop request could not be confirmed', {
          workerId: target.id,
          workerSessionId: target.sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        stopResult = {
          stopOutcome: 'unconfirmed',
          queuePaused: deps.getWorkerQueuePaused(target.sessionId),
        };
      }
      return { result, wasLiveBeforeDispatch, stopResult };
    } finally {
      await releaseWorkerDispatch(target.id);
    }
  }

  async function sendToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
  }, assertCurrent?: () => Promise<void>): Promise<SendToWorkerResult> {
    return dispatchToWorker({ ...params, mode: 'normal' }, assertCurrent) as Promise<SendToWorkerResult>;
  }

  async function interruptWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
  }): Promise<InterruptWorkerResult> {
    return dispatchToWorker({ ...params, mode: 'interrupt' }) as Promise<InterruptWorkerResult>;
  }

  async function dispatchToWorker(params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    mode: 'normal' | 'interrupt';
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
  }, captured?: () => Promise<void>): Promise<SendToWorkerResult | InterruptWorkerResult> {
    if (params.mode === 'interrupt' && params.imagePaths?.length) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: 'image attachments are not supported for interrupt_worker',
      };
    }
    const assertCurrent = captured ?? await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const assertDeliveryCurrent = await deps.captureDeliveryAuthority?.(params.callerLeadSessionId);
    const resolved = await resolveWorkerRef(params.callerLeadSessionId, params.targetSessionId);
    if (!resolved.ok) {
      return {
        ok: false,
        errorCode: resolved.errorCode,
        message:
          resolved.errorCode === 'NOT_FOUND'
            ? `worker session ${params.targetSessionId} not found`
            : resolved.message,
      };
    }
    const workerIdentity = {
      workerId: resolved.link.workerId,
      workerSessionId: resolved.link.workerSessionId,
      ...(resolved.worker.label ? { workerLabel: resolved.worker.label } : {}),
      ...(resolved.worker.role ? { workerRole: resolved.worker.role } : {}),
    };
    const staleFailureNotices = resolved.worker.status === 'error'
      ? await listQueuedFailureNotices(params.callerLeadSessionId, resolved.worker.sessionId).catch(() => [])
      : [];
    const supersededNotices = async (): Promise<{ supersededFailureNotices?: WithdrawnFailureNotice[] }> => {
      if (staleFailureNotices.length === 0) return {};
      const withdrawn = await withdrawQueuedFailureNotices(
        params.callerLeadSessionId, resolved.worker.sessionId, staleFailureNotices,
      );
      return withdrawn.length > 0 ? { supersededFailureNotices: withdrawn } : {};
    };
    const execution = await dispatchResolvedWorker({
      resolved,
      message: params.message,
      mode: params.mode,
      ...(params.delivery ? { delivery: params.delivery } : {}),
      ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
      assertCurrent,
      assertDeliveryCurrent,
      dispatchMeta: {
        source: 'maker-ipc/collab',
        context:
          params.mode === 'normal'
            ? `send_to_worker/${resolved.worker.sessionId}/dispatch-worker-message`
            : `interrupt_worker/${resolved.worker.sessionId}/reserve-next-input`,
      },
    });
    if (params.mode === 'interrupt') {
      if (!execution.result.ok) {
        return sendToWorkerFailureFromDispatchOutcome(execution.result.dispatchOutcome);
      }
      return {
        ok: true,
        ...workerIdentity,
        agentKind: resolved.worker.session.agentKind,
        queuedMessageId: execution.result.clientId,
        stopOutcome: execution.stopResult?.stopOutcome ?? 'unconfirmed',
        queuePaused:
          execution.stopResult?.queuePaused ??
          deps.getWorkerQueuePaused(resolved.worker.sessionId),
        ...(await supersededNotices()),
      };
    }
    const dispatchResult = mapNormalDispatchResult(resolved.worker, execution);
    if (!dispatchResult.dispatched && dispatchResult.queued !== true) {
      return sendToWorkerFailureFromDispatchOutcome(dispatchResult.dispatchOutcome);
    }

    return {
      ok: true,
      ...workerIdentity,
      agentKind: dispatchResult.agentKind,
      wakeKind: dispatchResult.wakeKind,
      targetTitle: dispatchResult.targetTitle,
      targetLastUserSendAt: dispatchResult.targetLastUserSendAt,
      ...(dispatchResult.queued === true
        ? {
            queuedMessageId: dispatchResult.queuedMessageId,
            ...(dispatchResult.steerFallbackReason
              ? { steerFallbackReason: dispatchResult.steerFallbackReason }
              : {}),
          }
        : {}),
      ...(await supersededNotices()),
    };
  }

  async function idleWorker(
    params: { callerLeadSessionId: string; workerId: string; expectedStatus?: 'done' },
    opts?: IdleWorkerOptions,
  ): Promise<OrcaOkResult> {
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (!found.ok) return workerRefFailureForControl(params.workerId, found);

    const performIdle = async (
      current: Extract<Awaited<ReturnType<typeof resolveWorkerRef>>, { ok: true }>,
    ): Promise<OrcaOkResult> => {
      const { link, worker } = current;
      await opts?.assertCurrent?.();
      if (params.expectedStatus && worker.status !== params.expectedStatus) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} is ${worker.status}, expected ${params.expectedStatus}`,
        };
      }
      if (worker.status === 'idle') {
        return {
          ok: false,
          errorCode: 'ALREADY_IDLE',
          message: `worker ${params.workerId} is already idle`,
        };
      }
      if (params.expectedStatus && deps.getLiveSession(worker.sessionId)?.isTurnRunning()) {
        if (params.expectedStatus === 'done' && !opts?.deferredRetry) {
          deferDoneAcknowledgement(worker.id, await captureDeferredAuthority(params.callerLeadSessionId, opts), opts?.writer);
        }
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has an active turn`,
        };
      }
      if (params.expectedStatus && deps.hasSendToSessionLock(worker.sessionId)) {
        if (params.expectedStatus === 'done' && !opts?.deferredRetry) {
          deferDoneAcknowledgement(worker.id, await captureDeferredAuthority(params.callerLeadSessionId, opts), opts?.writer);
        }
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has a send in progress`,
        };
      }
      if (params.expectedStatus && (await deps.hasPendingWorkerInput(worker.sessionId))) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has queued input`,
        };
      }
      if (params.expectedStatus && hasOpenPeerLeadAssignmentForWorker(worker.sessionId)) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has an open peer assignment`,
        };
      }

      await opts?.assertCurrent?.();
      const didIdle = params.expectedStatus
        ? (opts?.writer ? opts.writer.acknowledge(worker) : await deps.markWorkerIdleIfStatus(worker.id, params.expectedStatus))
        : (await deps.markWorkerIdle(worker.id), true);
      if (!didIdle) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} is no longer ${params.expectedStatus}`,
        };
      }
      const rollbackDoneAcknowledgement = async (): Promise<void> => {
        if (opts?.writer) {
          if (!opts.writer.restore(worker)) return;
          opts.writer.write();
        } else await deps.restoreWorkerDoneIfIdle(worker.id);
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      };
      const assertAfterIdle = async () => {
        try { await opts?.assertCurrent?.(); }
        catch (err) {
          if (params.expectedStatus && !opts?.writer) await rollbackDoneAcknowledgement();
          throw err;
        }
      };
      if (params.expectedStatus && (await deps.hasPendingWorkerInput(worker.sessionId))) {
        await rollbackDoneAcknowledgement();
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has queued input`,
        };
      }
      if (params.expectedStatus && hasOpenPeerLeadAssignmentForWorker(worker.sessionId)) {
        await rollbackDoneAcknowledgement();
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has an open peer assignment`,
        };
      }
      if (params.expectedStatus) {
        await assertAfterIdle();
        const didClose = await closeWorkerSessionIfIdleBestEffort(worker.sessionId, 'idleWorker', false, assertAfterIdle);
        if (!didClose) {
          await assertAfterIdle();
          await rollbackDoneAcknowledgement();
          if (params.expectedStatus === 'done' && !opts?.deferredRetry) {
            await opts?.assertCurrent?.();
            const authority = await captureDeferredAuthority(params.callerLeadSessionId, opts);
            await opts?.assertCurrent?.();
            deferDoneAcknowledgement(worker.id, authority, opts?.writer);
          }
          return {
            ok: false,
            errorCode: 'WORKER_STATE_CHANGED',
            message: `worker ${params.workerId} has an active turn`,
          };
        }
      }
      opts?.writer?.write();
      deps.cancelWorkerResume?.(worker.sessionId);
      await assertAfterIdle();
      opts?.writer?.write();
      if (!params.expectedStatus) {
        await persistAbandonedPeerAssignments(worker.sessionId);
      }
      clearRuntimeState(worker.sessionId);
      const remoteRuntimeRetained = !params.expectedStatus && await deps.isRemoteWorkerSession?.(worker.sessionId) === true;
      if (!params.expectedStatus) {
        await closeWorkerSessionBestEffort(worker.sessionId, 'idleWorker', opts?.assertCurrent);
      }
      deferredDoneAcknowledgements.delete(worker.id);
      deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      return { ok: true, workerId: worker.id, ...(remoteRuntimeRetained ? { remoteRuntimeRetained: true as const } : {}) };
    };

    if (!params.expectedStatus) return performIdle(found);

    return withWorkerTransition(found.worker.id, async () => {
      if ((activeWorkerDispatches.get(found.worker.id) ?? 0) > 0) {
        return {
          ok: false,
          errorCode: 'WORKER_STATE_CHANGED',
          message: `worker ${params.workerId} has a dispatch in progress`,
        };
      }
      const current = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
      if (!current.ok) return workerRefFailureForControl(params.workerId, current);
      return performIdle(current);
    });
  }

  function clearArchiveState(link: OrcaWorkerLinkSnapshot): void {
    clearRuntimeState(link.workerSessionId);
    deps.forgetWorkerSession?.(link.workerSessionId);
    deferredDoneAcknowledgements.delete(link.workerId);
    deps.cancelWorkerResume?.(link.workerSessionId);
  }

  async function reportWorkerArchived(link: OrcaWorkerLinkSnapshot, assertCurrent?: () => void): Promise<number> {
    deps.broadcastOrcaWorkerChanged(link.leadSessionId);
    const withdrawn = await withdrawQueuedFailureNotices(link.leadSessionId, link.workerSessionId, undefined, assertCurrent);
    return withdrawn.length;
  }

  async function completeSettledRemoteWorkerArchive(link: OrcaWorkerLinkSnapshot, assertCurrent: () => void): Promise<number> {
    assertCurrent();
    clearArchiveState(link);
    return reportWorkerArchived(link, assertCurrent);
  }

  async function archiveWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    onlyIfIdle?: boolean;
    beforeArchive?: () => Promise<void>;
    assertCurrent?: () => void;
    writer?: WorkerLifecycleWriter;
    preserveErrorStatus?: boolean;
  }): Promise<OrcaOkResult> {
    const perform = async (): Promise<OrcaOkResult> => {
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (!found.ok) return workerRefFailureForControl(params.workerId, found);
    const { link, worker } = found;

    const archive = async (): Promise<OrcaOkResult> => {
    await params.beforeArchive?.();
    if (params.onlyIfIdle) {
      if ((activeWorkerDispatches.get(worker.id) ?? 0)>0 || hasOpenPeerLeadAssignmentForWorker(worker.sessionId) || await deps.hasPendingWorkerInput(worker.sessionId) || !await closeWorkerSessionIfIdleBestEffort(worker.sessionId,'releaseWorker',true,params.beforeArchive,{ intent: 'explicit-release' })) return {ok:false,errorCode:'WORKER_STATE_CHANGED',message:'Worker has active or queued input'};
      if (hasOpenPeerLeadAssignmentForWorker(worker.sessionId) || await deps.hasPendingWorkerInput(worker.sessionId)) return {ok:false,errorCode:'WORKER_STATE_CHANGED',message:'Worker has queued input'};
    }
    const remote = await deps.isRemoteWorkerSession?.(worker.sessionId);
    await params.beforeArchive?.();
    if (!remote) {
      clearArchiveState(link);
      await params.beforeArchive?.();
      await closeWorkerSessionBestEffort(worker.sessionId, 'archiveWorker', params.beforeArchive);
      await params.beforeArchive?.();
    }
    try {
      const archiveSession = () => deps.archiveWorkerSession(
        worker.sessionId, params.beforeArchive, ...(params.assertCurrent ? [params.assertCurrent] as const : []));
      if (params.writer) await params.writer.archive(worker, archiveSession);
      else await archiveSession();
    } catch (error) {
      const failure = /^\[(UNSUPPORTED_CAPABILITY|WORKER_STATE_CHANGED)\] (.+)$/s.exec(error instanceof Error ? error.message : '');
      if (failure) return { ok: false, errorCode: failure[1], message: failure[2] };
      throw error;
    }
    await params.beforeArchive?.();
    params.writer?.write();
    if (remote) clearArchiveState(link);
    if (!params.writer && !(params.preserveErrorStatus && worker.status === 'error')) {
      await deps.updateWorkerStatus(worker.id, 'done');
    }
    const withdrawn = await reportWorkerArchived(link, params.writer?.write ?? params.assertCurrent);
    return {
      ok: true,
      workerId: worker.id,
      ...(withdrawn > 0 ? { withdrawnFailureNotices: withdrawn } : {}),
    };
    };
    if (params.onlyIfIdle && deps.hasSendToSessionLock(worker.sessionId)) return {ok:false,errorCode:'WORKER_STATE_CHANGED',message:'Worker has a send in progress'};
    return params.onlyIfIdle ? deps.withSessionSendLock(worker.sessionId, archive) : archive();
    };
    return params.onlyIfIdle ? withWorkerTransition(params.workerId,perform) : perform();
  }

  async function resolveWorkerSession(params: { callerLeadSessionId: string; workerId: string }) {
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (found.ok) return { ok: true as const, workerId: found.worker.id, sessionId: found.worker.sessionId };
    return found.errorCode === 'NOT_FOUND'
      ? { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: `worker ${params.workerId} not found` }
      : { ok: false as const, errorCode: 'INTERNAL' as const, message: found.message };
  }

  async function updateWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    role?: string;
    label?: string;
  }, assertCurrent?: () => void): Promise<UpdateWorkerResult> {
    assertCurrent?.();
    const initial = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
    if (!initial.ok) {
      if (initial.errorCode === 'NOT_FOUND') {
        return { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${params.workerId} not found` };
      }
      return { ok: false, errorCode: 'INTERNAL', message: initial.message };
    }
    return withWorkerIdentityUpdate(initial.worker.id, async () => {
      const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerId);
      if (!found.ok) {
        if (found.errorCode === 'NOT_FOUND') {
          return { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: `worker ${params.workerId} not found` };
        }
        return { ok: false as const, errorCode: 'INTERNAL' as const, message: found.message };
      }
      const { link, worker } = found;
      if (params.role === undefined && params.label === undefined) {
        return { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: 'role or label required' };
      }

      let role = worker.role;
      if (params.role !== undefined) {
        const normalized = normalizeOrcaWorkerRole(params.role);
        if (!normalized.ok) return { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: normalized.message };
        role = normalized.value;
      }
      let label = worker.label;
      if (params.label !== undefined) {
        const normalized = normalizeOrcaWorkerLabel(params.label);
        if (!normalized.ok) return { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: normalized.message };
        label = normalized.value;
      }

      assertCurrent?.();
      if (role === worker.role && label === worker.label) {
        return { ok: true as const, workerId: worker.id, role, label };
      }

      const updated = await deps.updateWorkerIdentity({
        leadSessionId: params.callerLeadSessionId,
        workerId: worker.id,
        role,
        label,
        previousRole: worker.role,
        previousLabel: worker.label,
      }, assertCurrent);
      if (!updated.ok) {
        if (updated.errorCode === 'DUPLICATE_LABEL') {
          return {
            ok: false as const,
            errorCode: 'DUPLICATE_LABEL' as const,
            message: `label "${label}" already used in this team`,
          };
        }
        return { ok: false as const, errorCode: 'WORKER_NOT_FOUND' as const, message: `worker ${params.workerId} not found` };
      }
      publishMemberChange(deps.broadcastOrcaWorkerChanged, link.leadSessionId);
      return { ok: true as const, workerId: worker.id, role, label };
    });
  }

  async function withWorkerIdentityUpdate<T>(
    workerId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = workerIdentityTails.get(workerId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    workerIdentityTails.set(workerId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (workerIdentityTails.get(workerId) === current) {
        workerIdentityTails.delete(workerId);
      }
    }
  }

  function queuedMessageSource(
    item: AgentInputQueuedMessage,
    callerLeadSessionId?: string,
  ): WorkerQueuedMessageSnapshot['source'] {
    if (item.origin?.kind === 'orca') {
      if (callerLeadSessionId) {
        return isLeadAuthoredOrcaQueueItem(item, callerLeadSessionId) ? 'lead' : 'worker';
      }
      if (isOrcaPeerDeliveryItem(item) || item.orcaReportDelivery || item.origin.autoBridge) {
        return 'worker';
      }
      return 'lead';
    }
    if (item.origin?.kind === 'scheduler') return 'scheduler';
    return 'user';
  }

  async function resolveQueueTarget(
    callerLeadSessionId: string,
    workerRef: string | undefined,
  ): Promise<
    | { ok: true; sessionId: string; worker: OrcaWorkerRecordSnapshot | null }
    | { ok: false; errorCode: 'WORKER_NOT_FOUND' | 'INTERNAL'; message: string }
  > {
    if (workerRef === undefined) return { ok: true, sessionId: callerLeadSessionId, worker: null };
    const found = await resolveWorkerRef(callerLeadSessionId, workerRef);
    if (found.ok) return { ok: true, sessionId: found.worker.sessionId, worker: found.worker };
    return found.errorCode === 'NOT_FOUND'
      ? { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${workerRef} not found` }
      : { ok: false, errorCode: 'INTERNAL', message: found.message };
  }

  function authorizeOrcaQueueItem(
    entry: AgentInputQueuedMessage,
    queuedMessageId: string,
    ownQueue: boolean,
    callerLeadSessionId: string,
  ): { ok: true } | { ok: false; message: string } {
    if (ownQueue) {
      if (entry.origin?.kind === 'orca') return { ok: true };
      return {
        ok: false,
        message: `queued message ${queuedMessageId} is not a collaboration message; user/scheduler queued messages cannot be changed`,
      };
    }
    if (isLeadAuthoredOrcaQueueItem(entry, callerLeadSessionId)) return { ok: true };
    return {
      ok: false,
      message: `queued message ${queuedMessageId} was not sent by the lead; peer/worker/user/scheduler queued messages cannot be modified`,
    };
  }

  async function listWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }): Promise<ListWorkerQueuedMessagesResult> {
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const snapshot = await deps.getSessionQueueSnapshot(target.sessionId);
    if ('errorCode' in snapshot) return snapshot;
    const pendingById = new Map(snapshot.pendingQueue.map((item) => [item.clientId, item]));
    const messages = (
      snapshot.inspectionMessages ??
      snapshot.pendingQueue.map((item, index): WorkerQueuedMessageSnapshot => {
        const source = queuedMessageSource(item, params.callerLeadSessionId);
        const content =
          item.origin?.kind === 'orca' ? (item.origin.displayText ?? item.text) : item.text;
        return {
          queuedMessageId: item.clientId,
          position: index,
          source,
          content,
          consuming: snapshot.consumingClientIds.includes(item.clientId),
          held: item.held === true,
        };
      })
    ).map((entry) => {
      if (target.worker === null) {
        return entry.source === 'lead' ? { ...entry, source: 'worker' as const } : entry;
      }
      const pendingItem = pendingById.get(entry.queuedMessageId);
      if (
        pendingItem
        && pendingItem.origin?.kind === 'orca'
        && !isLeadAuthoredOrcaQueueItem(pendingItem, params.callerLeadSessionId)
      ) {
        return { ...entry, source: 'worker' as const };
      }
      return entry;
    });
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      workerSessionId: target.sessionId,
      status: target.worker?.status ?? 'lead',
      isWorking: snapshot.isWorking,
      willQueue: snapshot.willQueue,
      queuePaused: snapshot.queuePaused,
      queueHeld: snapshot.queueHeld ?? snapshot.pendingQueue.some((item) => item.held === true),
      messages,
    };
  }

  async function steerWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<SteerWorkerQueuedMessageResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.steer({
      beforeMutation: assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) =>
        authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue, params.callerLeadSessionId),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    if (!ownQueue && controlled.delivery === 'steered' && getActivePeerCollabHub()) {
      const activeSnap = deps.getActiveTurnDeliveredInputs?.(target.sessionId) ?? null;
      const activeLeadIds = resolveEnteredLeadAssignmentIds(activeSnap?.inputs ?? []);
      const existingMap = peerLeadAssignments.get(target.sessionId);
      const hasOtherOpenLead =
        activeLeadIds.some((id) => id !== params.queuedMessageId)
        || Boolean(
          existingMap
          && [...existingMap.values()].some(
            (rec) =>
              rec.assignmentId !== params.queuedMessageId
              && (rec.status === 'active' || rec.status === 'waiting_peer'),
          ),
        );
      if (hasOtherOpenLead) {
        dropPeerLeadAssignment(target.sessionId, params.queuedMessageId);
      }
    }
    deps.log.info('orca queued message steer requested', {
      targetSessionId: target.sessionId,
      ownQueue,
      queuedMessageId: params.queuedMessageId,
      delivery: controlled.delivery,
    });
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
      delivery: controlled.delivery,
      ...(controlled.delivery === 'queued' ? { reason: controlled.reason } : {}),
    };
  }

  async function moveWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }): Promise<MoveWorkerQueuedMessageResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.move({
      beforeMutation: assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      position: params.position,
      authorize: (entry) =>
        authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue, params.callerLeadSessionId),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
      position: controlled.position,
    };
  }

  async function holdWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }): Promise<HoldWorkerQueuedMessageResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const target = await resolveQueueTarget(params.callerLeadSessionId, params.workerRef);
    if (!target.ok) return target;
    const ownQueue = target.worker === null;
    const controlled = await queueControl.hold({
      beforeMutation: assertCurrent,
      sessionId: target.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) =>
        authorizeOrcaQueueItem(entry, params.queuedMessageId, ownQueue, params.callerLeadSessionId),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, ownQueue);
    deps.log.info('orca queued message paused', {
      targetSessionId: target.sessionId,
      ownQueue,
      queuedMessageId: params.queuedMessageId,
    });
    return {
      ok: true,
      workerId: target.worker?.id ?? null,
      queuedMessageId: params.queuedMessageId,
    };
  }

  async function releaseOwnQueueHold(params: {
    callerLeadSessionId: string;
    queuedMessageId?: string;
  }): Promise<{ ok: true; released: true } | WorkerQueuedMessageFailure> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const controlled = await queueControl.releaseHold({
      beforeMutation: assertCurrent,
      sessionId: params.callerLeadSessionId,
      ...(params.queuedMessageId !== undefined ? { queuedMessageId: params.queuedMessageId } : {}),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled, true);
    return { ok: true, released: true };
  }

  async function updateWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }): Promise<WorkerQueuedMessageControlResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    const controlled = await queueControl.update({
      beforeMutation: assertCurrent,
      sessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
      message: params.message,
      authorize: (entry) =>
        authorizeOrcaQueueItem(entry, params.queuedMessageId, false, params.callerLeadSessionId),
      rebuild: (entry, message) => rebuildQueuedOrcaLeadMessage(entry, message, found.worker.id),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled);
    deps.log.info('orca lead updated queued worker message', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
    });
    return { ok: true, workerId: found.worker.id, queuedMessageId: params.queuedMessageId };
  }

  async function cancelWorkerQueuedMessage(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }): Promise<WorkerQueuedMessageControlResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    const controlled = await queueControl.cancel({
      beforeMutation: assertCurrent,
      sessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
      authorize: (entry) =>
        authorizeOrcaQueueItem(entry, params.queuedMessageId, false, params.callerLeadSessionId),
    });
    if (!controlled.ok) return mapWorkerQueueControlFailure(controlled);
    dropLeadDispatchFact(params.callerLeadSessionId, params.queuedMessageId);
    const droppedOpenLeadSessionId = dropPeerLeadAssignment(found.worker.sessionId, params.queuedMessageId);
    if (
      getActivePeerCollabHub()
      && !hasOpenPeerLeadAssignmentForWorker(found.worker.sessionId)
      && !deps.getLiveSession(found.worker.sessionId)?.isTurnRunning?.()
    ) {
      settlePeerPendingReport(found.worker.sessionId, droppedOpenLeadSessionId ?? undefined);
    }
    deps.log.info('orca lead cancelled queued worker message', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      queuedMessageId: params.queuedMessageId,
    });
    return { ok: true, workerId: found.worker.id, queuedMessageId: params.queuedMessageId };
  }

  async function mergeWorkerQueuedMessages(params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageIds: string[];
    message: string;
  }): Promise<MergeWorkerQueuedMessagesResult> {
    const assertCurrent = await deps.captureControlAuthority?.(params.callerLeadSessionId);
    const found = await resolveWorkerRef(params.callerLeadSessionId, params.workerRef);
    if (!found.ok) {
      return found.errorCode === 'NOT_FOUND'
        ? {
            ok: false,
            errorCode: 'WORKER_NOT_FOUND',
            message: `worker ${params.workerRef} not found`,
          }
        : { ok: false, errorCode: 'INTERNAL', message: found.message };
    }
    if (
      params.queuedMessageIds.length < 2 ||
      new Set(params.queuedMessageIds).size !== params.queuedMessageIds.length ||
      params.message.trim().length === 0
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message:
          'queued_message_ids must contain at least two unique ids and message must not be empty',
      };
    }

    const restored = await deps.ensureWorkerQueueRestored(found.worker.sessionId);
    if (typeof restored !== 'boolean') return restored;
    if (!restored) {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: 'worker queue could not be restored; no messages were changed',
      };
    }
    const beforeMerge = await deps.getSessionQueueSnapshot(found.worker.sessionId);
    if ('errorCode' in beforeMerge) return beforeMerge;
    if (
      beforeMerge.pendingQueue.some(
        (item) => item.held === true && params.queuedMessageIds.includes(item.clientId),
      )
    ) {
      const current = await listWorkerQueuedMessages({
        callerLeadSessionId: params.callerLeadSessionId,
        workerRef: params.workerRef,
      });
      return {
        ok: false,
        errorCode: 'QUEUE_HAS_HELD',
        message: 'one of the messages to merge is paused; resume it before merging',
        messages: current.ok ? current.messages : [],
      };
    }
    await assertCurrent?.();
    const merged = deps.mergeQueuedMessages(
      found.worker.sessionId,
      params.queuedMessageIds,
      (targets) => {
        if (targets.some((item) => !isLeadAuthoredOrcaQueueItem(item, params.callerLeadSessionId)))
          return null;
        if (targets.some((item) => item.held === true)) return null;
        const survivor = targets[0]!;
        const mergedFiles = [
          ...(survivor.files ?? []),
          ...targets.slice(1).flatMap((item) => item.files ?? []),
        ];
        return rebuildQueuedOrcaLeadMessage(
          mergedFiles.length > 0 ? { ...survivor, files: mergedFiles } : survivor,
          params.message,
          found.worker.id,
        );
      },
    );
    const latest = await listWorkerQueuedMessages({
      callerLeadSessionId: params.callerLeadSessionId,
      workerRef: params.workerRef,
    });
    const messages = latest.ok ? latest.messages : [];
    if (!merged) {
      return {
        ok: false,
        errorCode: 'QUEUE_CHANGED',
        message:
          'worker queue changed before the messages could be merged; inspect the latest queue and retry',
        messages,
      };
    }
    for (const id of params.queuedMessageIds.slice(1)) {
      dropLeadDispatchFact(params.callerLeadSessionId, id);
      dropPeerLeadAssignment(found.worker.sessionId, id);
    }
    deps.log.info('orca lead merged queued worker messages', {
      workerId: found.worker.id,
      workerSessionId: found.worker.sessionId,
      survivorQueuedMessageId: params.queuedMessageIds[0],
      mergedCount: params.queuedMessageIds.length,
    });
    return {
      ok: true,
      workerId: found.worker.id,
      queuedMessageId: params.queuedMessageIds[0]!,
      messages,
    };
  }

  function mapWorkerQueueControlFailure(
    failure: {
      ok: false;
      errorCode: string;
      message: string;
    },
    ownQueue = false,
  ): WorkerQueuedMessageFailure {
    return {
      ok: false,
      errorCode:
        failure.errorCode === 'NOT_AUTHORIZED'
          ? ownQueue ? 'NOT_ORCA_MESSAGE' : 'NOT_LEAD_MESSAGE'
          : (failure.errorCode as WorkerQueuedMessageFailureCode),
      message: failure.message,
    };
  }

  async function closeWorkerSessionBestEffort(sessionId: string, owner: string, assertCurrent?: () => Promise<void>): Promise<void> {
    let authorityRejected = false;
    const beforeClose = assertCurrent ? async () => {
      try { await assertCurrent(); }
      catch (err) { authorityRejected = true; throw err; }
    } : undefined;
    try {
      if (owner === 'archiveWorker') await deps.closeWorkerSession(sessionId, beforeClose, 'archive');
      else if (beforeClose) await deps.closeWorkerSession(sessionId, beforeClose);
      else await deps.closeWorkerSession(sessionId);
    } catch (err) {
      if (authorityRejected) throw err;
      deps.log.warn(`${owner}: close worker session failed`, {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function closeWorkerSessionIfIdleBestEffort(
    sessionId: string,
    owner: string,
    sendLockHeld = false,
    beforeClose?: () => Promise<void>,
    options?: { intent: 'explicit-release' },
  ): Promise<boolean> {
    let authorityRejected = false;
    const assertCloseAuthority = async () => {
      try { await beforeClose?.(); }
      catch (err) { authorityRejected = true; throw err; }
    };
    try {
      const runtime = deps.getLiveSession(sessionId);
      const generation = runtime?.getTurnGeneration?.();
      if (runtime?.hasLiveBackgroundWork) {
        const busy = await runtime.hasLiveBackgroundWork();
        const queued = !busy && await deps.hasPendingWorkerInput(sessionId);
        await assertCloseAuthority();
        if (busy || queued) return false;
        if (deps.getLiveSession(sessionId) !== runtime
          || runtime.getTurnGeneration?.() !== generation) return false;
      }
      const didClose = await (options
        ? deps.closeWorkerSessionIfIdle(sessionId, sendLockHeld, options)
        : sendLockHeld ? deps.closeWorkerSessionIfIdle(sessionId, true) : deps.closeWorkerSessionIfIdle(sessionId));
      await assertCloseAuthority();
      return didClose;
    } catch (err) {
      if (authorityRejected) throw err;
      await assertCloseAuthority();
      deps.log.warn(`${owner}: close idle worker session failed`, {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async function runDeferredDoneAcknowledgementRetry(
    link: OrcaWorkerLinkSnapshot,
    retryAuthority: (() => Promise<void>) | undefined,
    retryWriter: WorkerLifecycleWriter | undefined,
  ): Promise<void> {
    const acknowledged = await idleWorker(
      {
        callerLeadSessionId: link.leadSessionId,
        workerId: link.workerId,
        expectedStatus: 'done',
      },
      { deferredRetry: true, assertCurrent: retryAuthority, writer: retryWriter },
    ).catch((err): OrcaOkResult => ({
      ok: false,
      errorCode: 'INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    }));
    if (!acknowledged.ok) {
      deps.log.info('orca deferred done acknowledgement skipped', {
        workerId: link.workerId,
        leadSessionId: link.leadSessionId,
        sessionId: link.workerSessionId,
        errorCode: acknowledged.errorCode,
        message: acknowledged.message,
      });
    }
  }

  async function handlePeerCollabWorkerTerminalTurn(input: {
    peerHub: Pick<
      OrcaPeerCollabHub,
      | 'isEnabled'
      | 'resolveTurnLeadAssignments'
      | 'evaluateWorkerTurnPeerState'
      | 'recordLeadAssignmentSettlement'
      | 'getLeadAssignmentReportCoverage'
    >;
    params: WorkerTerminalTurnParams;
    capture: WorkerTerminalTurnCapture;
    link: OrcaWorkerLinkSnapshot;
    manualInterruptOwnership: OrcaManualInterruptSnapshot | null;
    ownsRuntime: () => boolean;
  }): Promise<boolean> {
    const { peerHub, params, capture, link, manualInterruptOwnership, ownsRuntime } = input;
    const autoBridgeAtEntry = capture.autoBridgeIdentity;
    for (;;) {
      const peerInFlight = peerSessionReportsInFlight.get(params.sessionId);
      const legacyInFlight = autoBridge.get(params.sessionId)?.reportsInFlight;
      const pendingWaits = [
        ...(peerInFlight ? [...peerInFlight] : []),
        ...(legacyInFlight ? [...legacyInFlight] : []),
      ];
      if (pendingWaits.length === 0) break;
      await Promise.all(pendingWaits);
    }

    let peerManualSuppressed = false;
    let staleStoppedTerminal = false;
    let workerMissing = false;
    let currentManualInterruptOwnership = manualInterruptOwnership;
    for (;;) {
      let provisionalWait:
        | {
            settlement: Promise<ProvisionalDispatchSettlement>;
            capturedIdentity: 'previous' | 'current';
          }
        | undefined;
      await withWorkerTransition(link.workerId, async () => {
        const currentAutoBridge = autoBridge.get(params.sessionId) ?? null;
        const currentManualInterrupt = deps.getManualInterrupt(params.sessionId);
        const previous = findProvisionalPrevious(params.sessionId, autoBridgeAtEntry);
        if (previous && currentManualInterruptOwnership === previous.previousManualInterrupt) {
          provisionalWait = { settlement: previous.settlement, capturedIdentity: 'previous' };
          return;
        }
        const provisional = provisionalDispatches.get(params.sessionId);
        if (provisional) {
          if (
            autoBridgeAtEntry === provisional.currentPending
            && currentManualInterruptOwnership === currentManualInterrupt
          ) {
            provisionalWait = {
              settlement: provisional.settlement,
              capturedIdentity: 'current',
            };
            return;
          }
        }
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        if (!worker) {
          deferredDoneAcknowledgements.delete(link.workerId);
          clearRuntimeState(params.sessionId);
          workerMissing = true;
          return;
        }
        if (currentManualInterruptOwnership) {
          if (
            currentManualInterrupt !== currentManualInterruptOwnership
            || currentAutoBridge !== autoBridgeAtEntry
            || !ownsRuntime()
          ) {
            staleStoppedTerminal = true;
            return;
          }
          await deps.markWorkerIdle(link.workerId);
          deps.broadcastOrcaWorkerChanged(link.leadSessionId);
          deferredDoneAcknowledgements.delete(link.workerId);
          if (!deps.getWorkerQueuePaused?.(params.sessionId)) {
            await persistAbandonedPeerAssignments(params.sessionId);
          }
          clearRuntimeState(params.sessionId);
          peerManualSuppressed = true;
          return;
        }
        const replacedByNewDispatch =
          currentAutoBridge !== null && currentAutoBridge !== autoBridgeAtEntry;
        if (
          ownsRuntime()
          && currentManualInterrupt === currentManualInterruptOwnership
          && !replacedByNewDispatch
          && worker.status === 'running'
        ) {
          await deps.updateWorkerStatus(link.workerId, params.status);
          deps.broadcastOrcaWorkerChanged(link.leadSessionId);
        }
      });
      if (provisionalWait) {
        const settlement = await provisionalWait.settlement;
        if (
          provisionalWait.capturedIdentity === 'previous'
          && settlement.outcome === 'rolled-back'
        ) {
          currentManualInterruptOwnership = settlement.manualInterrupt;
          continue;
        }
        if (
          provisionalWait.capturedIdentity === 'current'
          && settlement.outcome === 'committed'
        ) {
          continue;
        }
        if (currentManualInterruptOwnership) {
          staleStoppedTerminal = true;
        }
        break;
      }
      break;
    }
    if (workerMissing || staleStoppedTerminal) {
      return true;
    }
    if (peerManualSuppressed && currentManualInterruptOwnership) {
      deps.log.info('worker manual interrupt: suppressed auto-bridge', {
        workerId: link.workerId,
        leadSessionId: link.leadSessionId,
        sessionId: params.sessionId,
        reason: currentManualInterruptOwnership.reason,
        status: params.status,
      });
      return true;
    }

    const maybeRetryDeferredDoneAcknowledgement = async (): Promise<void> => {
      let retryAcknowledgeDone = false;
      let retryWriter: WorkerLifecycleWriter | undefined;
      let retryAuthority: (() => Promise<void>) | undefined;
      await withWorkerTransition(link.workerId, async () => {
        if (!deferredDoneAcknowledgements.has(link.workerId)) return;
        const currentAutoBridge = autoBridge.get(params.sessionId) ?? null;
        const currentManualInterrupt = deps.getManualInterrupt(params.sessionId);
        const replacedByNewDispatch =
          currentAutoBridge !== null && currentAutoBridge !== autoBridgeAtEntry;
        if (
          !ownsRuntime()
          || currentManualInterrupt !== currentManualInterruptOwnership
          || replacedByNewDispatch
          || hasOpenPeerLeadAssignmentForWorker(params.sessionId)
        ) {
          return;
        }
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        if (!worker) {
          deferredDoneAcknowledgements.delete(link.workerId);
          return;
        }
        if (worker.status !== 'done') {
          if (worker.status === 'error' || worker.status === 'idle') {
            deferredDoneAcknowledgements.delete(link.workerId);
          }
          return;
        }
        const deferred = deferredDoneAcknowledgements.get(link.workerId);
        retryWriter = deferred?.writer;
        retryAuthority = deferred?.assertDeliveryCurrent;
        retryAcknowledgeDone = deferredDoneAcknowledgements.delete(link.workerId);
      });
      if (!retryAcknowledgeDone) return;
      await runDeferredDoneAcknowledgementRetry(link, retryAuthority, retryWriter);
    };

    const ownsCapturedRuntime = ownsRuntime();
    const capturedFallbackText = ownsCapturedRuntime
      ? (peerCapturedText.get(params.sessionId)?.trim()
        || autoBridge.get(params.sessionId)?.capturedText.trim()
        || '')
      : '';
    if (ownsCapturedRuntime) {
      peerCapturedText.delete(params.sessionId);
    }
    const finalText =
      params.finalText.trim()
      || capturedFallbackText
      || params.diagnostic?.trim()
      || '(no output captured)';

    const snap = capture.deliveredTurn;
    const turnInstanceId = snap?.sessionInstanceId ?? null;
    const turnGeneration = snap?.vendorTurnGeneration ?? capture.turnGeneration ?? null;
    const currentRetrySourceIds = new Set(
      (snap?.inputs ?? [])
        .map((item) => item.retrySourceClientId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const retainedAll = peerUnresolvedExplicitReports.get(params.sessionId) ?? [];
    const matchedRetained: typeof retainedAll = [];
    const remainingRetained: typeof retainedAll = [];
    for (const entry of retainedAll) {
      const instanceMatches =
        entry.sessionInstanceId === null
        || turnInstanceId === null
        || entry.sessionInstanceId === turnInstanceId;
      const generationMatches =
        entry.vendorTurnGeneration === null
        || turnGeneration === null
        || entry.vendorTurnGeneration === turnGeneration;
      let retrySourceMatchesEntry = false;
      if (currentRetrySourceIds.size > 0) {
        const entryInputIds = new Set<string>();
        for (const orig of entry.capturedDelivered.inputs) {
          if (orig.clientId) entryInputIds.add(orig.clientId);
          if (orig.retrySourceClientId) entryInputIds.add(orig.retrySourceClientId);
          for (const alias of orig.mergedClientIds ?? []) {
            if (alias) entryInputIds.add(alias);
          }
          if (orig.orcaPeer?.teamMessageId) entryInputIds.add(orig.orcaPeer.teamMessageId);
        }
        retrySourceMatchesEntry = [...currentRetrySourceIds].some((id) => entryInputIds.has(id));
      }
      const sameInstanceStrict =
        entry.sessionInstanceId !== null
        && turnInstanceId !== null
        && entry.sessionInstanceId === turnInstanceId;
      const notOlderOnSameInstance =
        !sameInstanceStrict
        || entry.vendorTurnGeneration === null
        || turnGeneration === null
        || turnGeneration >= entry.vendorTurnGeneration;
      if (
        (instanceMatches && generationMatches)
        || (retrySourceMatchesEntry && notOlderOnSameInstance)
      ) {
        matchedRetained.push(entry);
      } else if (
        !instanceMatches
        || (
          entry.vendorTurnGeneration !== null
          && turnGeneration !== null
          && entry.vendorTurnGeneration > turnGeneration
        )
      ) {
        remainingRetained.push(entry);
      }
    }
    if (remainingRetained.length > 0) {
      peerUnresolvedExplicitReports.set(params.sessionId, remainingRetained);
    } else {
      peerUnresolvedExplicitReports.delete(params.sessionId);
    }
    let hasStillUnresolvedExplicitReport = false;
    const recheckSettlements: Array<{
      assignmentId: string;
      kind: 'confirmed' | 'unknown';
      delivered?: boolean;
      queuedMessageId?: string;
    }> = [];
    for (const entry of matchedRetained) {
      const recheck = await peerHub
        .resolveTurnLeadAssignments({
          sessionId: params.sessionId,
          deliveredTurn: entry.capturedDelivered,
          maxAttempts: 2,
        })
        .catch(() => ({
          provenanceComplete: false,
          lookupFailed: true,
          enteredLeadAssignmentIds: [],
          resumedLeadAssignmentIds: [],
          participatingLeadAssignmentIds: [],
        }));
      if (recheck.lookupFailed) {
        hasStillUnresolvedExplicitReport = true;
        continue;
      }
      if (recheck.provenanceComplete && recheck.participatingLeadAssignmentIds.length === 1) {
        recheckSettlements.push({
          assignmentId: recheck.participatingLeadAssignmentIds[0]!,
          kind: entry.kind,
          ...(entry.delivered ? { delivered: true } : {}),
          ...(entry.queuedMessageId ? { queuedMessageId: entry.queuedMessageId } : {}),
        });
      }
    }

    const inputKey =
      snap?.inputs.map((entry) => `${entry.delivery}:${entry.clientId}`).join('|')
      || params.sourceMessageClientId
      || capture.sourceMessageClientId
      || 'none';
    const turnKey = `${snap?.sessionInstanceId ?? ''}:${snap?.vendorTurnGeneration ?? capture.turnGeneration ?? ''}:${inputKey}`;

    let peerEval;
    try {
      peerEval = await peerHub.evaluateWorkerTurnPeerState({
        sessionId: params.sessionId,
        deliveredTurn: snap,
        finalText,
        status: params.status,
        turnKey,
      });
    } catch (err) {
      deps.log.warn('orca peer turn evaluation failed', {
        sessionId: params.sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      if (hasStillUnresolvedExplicitReport) return true;
      throw err;
    }
    if (!peerEval.enabled) return hasStillUnresolvedExplicitReport;

    const fromTurn = [...new Set([
      ...peerEval.enteredLeadAssignmentIds,
      ...peerEval.resumedLeadAssignmentIds,
    ])];
    const fallbackAssignmentId = params.sourceMessageClientId ?? capture.sourceMessageClientId;
    const participatingIds = snap
      ? fromTurn
      : fromTurn.length > 0
        ? fromTurn
        : fallbackAssignmentId
          ? [fallbackAssignmentId]
          : (() => {
              const existingMap = peerLeadAssignments.get(params.sessionId);
              if (!existingMap) return [];
              const activeOnly = [...existingMap.values()]
                .filter((rec) => rec.status === 'active')
                .map((rec) => rec.assignmentId);
              return activeOnly.length === 1 ? activeOnly : [];
            })();

    let readyUnsettled: PeerLeadAssignmentSnapshot[] = [];
    let orphanedCancelledToRemind: PeerLeadAssignmentSnapshot[] = [];
    let alreadyBridged = false;
    let autoBridgeInFlightPromise: Promise<void> | null = null;
    let resolveAutoBridgeInFlight: (() => void) | null = null;
    await withWorkerTransition(link.workerId, async () => {
      const hadOpenPeerLeadBefore = collectOpenPeerLeadSessionIds(params.sessionId).size > 0;
      const bridgedSet = peerBridgedTurns.get(params.sessionId);
      if (bridgedSet?.has(turnKey)) {
        alreadyBridged = true;
        return;
      }
      const persistedSettlements = peerEval.persistedAssignmentSettlements;
      const retryOriginIds = new Set(
        (snap?.inputs ?? [])
          .filter((entry) => entry.sourceKind === 'orca-lead' && Boolean(entry.retrySourceClientId))
          .map((entry) => entry.retrySourceClientId as string),
      );
      if (persistedSettlements) {
        const hydrateIds = new Set([...participatingIds, ...retryOriginIds]);
        for (const assignmentId of hydrateIds) {
          const persisted = persistedSettlements[assignmentId];
          if (!persisted) continue;
          const rec = ensurePeerLeadAssignment(params.sessionId, {
            assignmentId,
            workerId: link.workerId,
            leadSessionId: link.leadSessionId,
          });
          if (persisted === 'settled') {
            rec.status = 'settled';
            peerLeadErrorSettled.get(params.sessionId)?.delete(assignmentId);
          } else if (persisted === 'error_settled') {
            if (rec.status !== 'settled' && rec.status !== 'delivery_unknown' && rec.status !== 'reminded') {
              rec.status = 'settled';
              let errSet = peerLeadErrorSettled.get(params.sessionId);
              if (!errSet) {
                errSet = new Set();
                peerLeadErrorSettled.set(params.sessionId, errSet);
              }
              errSet.add(assignmentId);
            }
          } else if (persisted === 'delivery_unknown') {
            if (rec.status !== 'settled') {
              rec.status = 'delivery_unknown';
              markPeerLeadReportUncertain(params.sessionId, assignmentId);
            }
          } else if (persisted === 'reminded') {
            if (rec.status !== 'settled' && rec.status !== 'delivery_unknown') {
              rec.status = 'reminded';
            }
          }
        }
      }
      hydratePeerReportCoverageFromPersisted(
        params.sessionId,
        peerEval.persistedAssignmentReportCoverage,
      );
      const turnSettlementWrites: Array<{
        assignmentId: string;
        settlement: OrcaLeadAssignmentSettlementState | null;
        onlyIfCurrent?: OrcaLeadAssignmentSettlementState;
        reportCoverage?: OrcaLeadAssignmentReportCoverage;
      }> = [];
      for (const settlement of recheckSettlements) {
        const rec = ensurePeerLeadAssignment(params.sessionId, {
          assignmentId: settlement.assignmentId,
          workerId: link.workerId,
          leadSessionId: link.leadSessionId,
        });
        if (settlement.kind === 'confirmed') {
          rec.status = 'settled';
          peerLeadErrorSettled.get(params.sessionId)?.delete(settlement.assignmentId);
          const currentState = autoBridge.get(params.sessionId);
          const stillQueued =
            Boolean(settlement.queuedMessageId)
            && (!currentState || currentState.queuedReportIds.has(settlement.queuedMessageId!));
          const reportCoverage: OrcaLeadAssignmentReportCoverage | undefined =
            settlement.delivered || (stillQueued && settlement.queuedMessageId)
              ? {
                  ...(settlement.delivered ? { delivered: true } : {}),
                  ...(stillQueued && settlement.queuedMessageId
                    ? { queuedReportIds: [settlement.queuedMessageId] }
                    : {}),
                }
              : undefined;
          recordPeerAssignmentReportCoverage(params.sessionId, [settlement.assignmentId], {
            ...(settlement.delivered ? { delivered: true } : {}),
            ...(stillQueued && settlement.queuedMessageId ? { queuedMessageId: settlement.queuedMessageId } : {}),
          });
          if (settlement.queuedMessageId) {
            currentState?.queuedReportIds.delete(settlement.queuedMessageId);
          }
          turnSettlementWrites.push({
            assignmentId: settlement.assignmentId,
            settlement: 'settled',
            ...(reportCoverage ? { reportCoverage } : {}),
          });
        } else if (rec.status !== 'settled') {
          rec.status = 'delivery_unknown';
          markPeerLeadReportUncertain(params.sessionId, settlement.assignmentId);
          turnSettlementWrites.push({ assignmentId: settlement.assignmentId, settlement: 'delivery_unknown' });
        }
      }
      for (const assignmentId of participatingIds) {
        const rec = ensurePeerLeadAssignment(params.sessionId, {
          assignmentId,
          workerId: link.workerId,
          leadSessionId: link.leadSessionId,
        });
        if (
          rec.status === 'settled'
          && params.status === 'done'
          && retryOriginIds.has(assignmentId)
          && peerLeadErrorSettled.get(params.sessionId)?.has(assignmentId)
        ) {
          rec.status = 'active';
          peerLeadErrorSettled.get(params.sessionId)?.delete(assignmentId);
          peerReportCoverage.get(params.sessionId)?.delete(assignmentId);
          turnSettlementWrites.push({
            assignmentId,
            settlement: null,
            onlyIfCurrent: 'error_settled',
          });
        }
        if (
          rec.status === 'settled'
          || rec.status === 'reminded'
          || (rec.status === 'delivery_unknown' && isPeerLeadReportUncertain(params.sessionId, assignmentId))
        ) {
          continue;
        }
        const isUncertain = peerEval.uncertainLeadAssignmentIds.includes(assignmentId);
        const isWaiting = peerEval.waitingLeadAssignmentIds.includes(assignmentId);
        if (isUncertain) {
          rec.status = 'delivery_unknown';
        } else if (isWaiting) {
          rec.status = 'waiting_peer';
        } else if (rec.status === 'waiting_peer' || rec.status === 'delivery_unknown') {
          rec.status = 'active';
        }
      }
      for (const write of turnSettlementWrites) {
        await persistLeadAssignmentSettlement(
          peerHub,
          params.sessionId,
          write.assignmentId,
          write.settlement,
          write.onlyIfCurrent,
          write.reportCoverage,
        );
      }
      const map = peerLeadAssignments.get(params.sessionId);
      if (map) {
        for (const rec of map.values()) {
          if (rec.status !== 'active' && rec.status !== 'delivery_unknown') continue;
          if (rec.status === 'delivery_unknown' && isPeerLeadReportUncertain(params.sessionId, rec.assignmentId)) {
            continue;
          }
          if (peerEval.uncertainLeadAssignmentIds.includes(rec.assignmentId)) {
            rec.status = 'delivery_unknown';
          } else if (peerEval.waitingLeadAssignmentIds.includes(rec.assignmentId)) {
            rec.status = 'waiting_peer';
          }
        }
      }
      const reservedSet = peerLeadReportReserved.get(params.sessionId);
      readyUnsettled = participatingIds
        .map((id) => map?.get(id))
        .filter(
          (rec): rec is PeerLeadAssignmentSnapshot =>
            rec !== undefined && rec.status === 'active' && !reservedSet?.has(rec.assignmentId),
        );
      const participatingSet = new Set(participatingIds);
      const selfCancelledIds = peerEval.selfCancelledLeadAssignmentIds ?? [];
      orphanedCancelledToRemind = selfCancelledIds
        .filter((id) => !participatingSet.has(id))
        .map((id) => map?.get(id))
        .filter(
          (rec): rec is PeerLeadAssignmentSnapshot =>
            rec !== undefined
            && rec.status === 'waiting_peer'
            && !peerEval.waitingLeadAssignmentIds.includes(rec.assignmentId)
            && !peerEval.uncertainLeadAssignmentIds.includes(rec.assignmentId)
            && !reservedSet?.has(rec.assignmentId),
        );
      if ((readyUnsettled.length > 0 || orphanedCancelledToRemind.length > 0) && !alreadyBridged) {
        let nextReserved = peerLeadReportReserved.get(params.sessionId);
        if (!nextReserved) {
          nextReserved = new Set();
          peerLeadReportReserved.set(params.sessionId, nextReserved);
        }
        for (const rec of readyUnsettled) {
          nextReserved.add(rec.assignmentId);
        }
        for (const rec of orphanedCancelledToRemind) {
          nextReserved.add(rec.assignmentId);
        }
        let inFlightSet = peerSessionReportsInFlight.get(params.sessionId);
        if (!inFlightSet) {
          inFlightSet = new Set();
          peerSessionReportsInFlight.set(params.sessionId, inFlightSet);
        }
        const gate = new Promise<void>((resolve) => {
          resolveAutoBridgeInFlight = resolve;
        });
        autoBridgeInFlightPromise = gate;
        inFlightSet.add(gate);
      }
      if (
        readyUnsettled.length === 0
        && orphanedCancelledToRemind.length === 0
        && !hasOpenPeerLeadAssignmentForWorker(params.sessionId)
      ) {
        settlePeerPendingReport(params.sessionId, hadOpenPeerLeadBefore ? link.leadSessionId : undefined);
      }
    });

    if (alreadyBridged || (readyUnsettled.length === 0 && orphanedCancelledToRemind.length === 0)) {
      await maybeRetryDeferredDoneAcknowledgement();
      return true;
    }

    const reservedAssignmentIds = [
      ...readyUnsettled.map((rec) => rec.assignmentId),
      ...orphanedCancelledToRemind.map((rec) => rec.assignmentId),
    ];
    const releaseReservations = (ids: readonly string[] = reservedAssignmentIds) => {
      const currentReserved = peerLeadReportReserved.get(params.sessionId);
      if (!currentReserved) return;
      for (const id of ids) {
        currentReserved.delete(id);
      }
      if (currentReserved.size === 0) {
        peerLeadReportReserved.delete(params.sessionId);
      }
    };
    const finishAutoBridgeInFlight = () => {
      if (autoBridgeInFlightPromise) {
        const set = peerSessionReportsInFlight.get(params.sessionId);
        set?.delete(autoBridgeInFlightPromise);
        if (set && set.size === 0) peerSessionReportsInFlight.delete(params.sessionId);
      }
      resolveAutoBridgeInFlight?.();
    };

    const markTurnBridged = () => {
      let bridgedSet = peerBridgedTurns.get(params.sessionId);
      if (!bridgedSet) {
        bridgedSet = new Set();
        peerBridgedTurns.set(params.sessionId, bridgedSet);
      }
      bridgedSet.add(turnKey);
    };

    try {
      let readyHandled = readyUnsettled.length === 0;
      if (readyUnsettled.length > 0) {
        if (
          participatingIds.length === 1
          && readyUnsettled.length === 1
          && snap?.provenanceComplete !== false
          && !hasStillUnresolvedExplicitReport
        ) {
          const target = readyUnsettled[0]!;
          const report = params.status === 'error'
            ? `${ORCA_AUTO_BRIDGE_FAILURE_HEADER}\n\n${finalText}\n\n${buildWorkerFailureRecoveryNote(params.sessionId)}`
            : `[Auto-bridged: worker 已完成，系统自动回传结果]\n\n${finalText}`;
          const reportClientId = hashAutoBridgeId(
            'orca-ab',
            `${params.sessionId}|${target.assignmentId}|${turnKey}`,
          );
          let accepted = false;
          let deliveryUnknown = false;
          let autoBridgeDelivered = false;
          let autoBridgeQueuedMessageId: string | undefined;
          try {
            const delivery = await deps.sendAutoBridgeToLead(
              link.leadSessionId,
              report,
              link.workerId,
              params.remoteReport,
              reportClientId,
              target.assignmentId,
            );
            accepted = delivery.accepted;
            deliveryUnknown = delivery.deliveryUnknown === true;
            autoBridgeDelivered = delivery.delivered === true;
            autoBridgeQueuedMessageId = delivery.queuedMessageId;
          } catch (err) {
            deps.log.warn('orca auto-bridge failed', {
              sessionId: params.sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          await withWorkerTransition(link.workerId, async () => {
            try {
              const currentRec = peerLeadAssignments.get(params.sessionId)?.get(target.assignmentId);
              if (accepted) {
                if (currentRec && currentRec.status !== 'settled') currentRec.status = 'settled';
                const autoBridgeCoverage: OrcaLeadAssignmentReportCoverage | undefined =
                  autoBridgeDelivered || autoBridgeQueuedMessageId
                    ? {
                        ...(autoBridgeDelivered ? { delivered: true } : {}),
                        ...(autoBridgeQueuedMessageId ? { queuedReportIds: [autoBridgeQueuedMessageId] } : {}),
                      }
                    : undefined;
                if (autoBridgeCoverage) {
                  recordPeerAssignmentReportCoverage(params.sessionId, [target.assignmentId], {
                    ...(autoBridgeDelivered ? { delivered: true } : {}),
                    ...(autoBridgeQueuedMessageId ? { queuedMessageId: autoBridgeQueuedMessageId } : {}),
                  });
                }
                if (params.status === 'error') {
                  let errSet = peerLeadErrorSettled.get(params.sessionId);
                  if (!errSet) {
                    errSet = new Set();
                    peerLeadErrorSettled.set(params.sessionId, errSet);
                  }
                  errSet.add(target.assignmentId);
                } else {
                  peerLeadErrorSettled.get(params.sessionId)?.delete(target.assignmentId);
                }
                await persistLeadAssignmentSettlement(
                  peerHub,
                  params.sessionId,
                  target.assignmentId,
                  params.status === 'error' ? 'error_settled' : 'settled',
                  undefined,
                  autoBridgeCoverage,
                );
                readyHandled = true;
                if (orphanedCancelledToRemind.length === 0) markTurnBridged();
              } else if (deliveryUnknown) {
                if (currentRec && currentRec.status !== 'settled') {
                  currentRec.status = 'delivery_unknown';
                  markPeerLeadReportUncertain(params.sessionId, target.assignmentId);
                  const effective = await persistLeadAssignmentSettlement(
                    peerHub,
                    params.sessionId,
                    target.assignmentId,
                    'delivery_unknown',
                  );
                  if (effective === 'settled') currentRec.status = 'settled';
                }
                readyHandled = true;
                if (orphanedCancelledToRemind.length === 0) markTurnBridged();
              }
              if (!hasOpenPeerLeadAssignmentForWorker(params.sessionId)) {
                settlePeerPendingReport(params.sessionId, accepted || deliveryUnknown ? link.leadSessionId : undefined);
              }
            } finally {
              releaseReservations([target.assignmentId]);
            }
          });
        } else {
          const readyIds = readyUnsettled.map((rec) => rec.assignmentId);
          const waitingIds = participatingIds.filter(
            (id) => peerLeadAssignments.get(params.sessionId)?.get(id)?.status === 'waiting_peer',
          );
          const reminder =
            hasStillUnresolvedExplicitReport
              ? `[Auto-bridged reminder: Worker ${link.workerId} ended a turn after sending an explicit report whose assignment attribution could not be verified]\n\n` +
                `Unverified assignments in this turn (not marked completed): ${readyIds.join(', ')}.` +
                (waitingIds.length > 0 ? `\nAssignments still waiting on peers: ${waitingIds.join(', ')}.` : '') +
                `\nPlease inspect Worker output or request an explicit assignment report before marking it complete.`
              : snap?.provenanceComplete === false && participatingIds.length === 1
                ? `[Auto-bridged reminder: Worker ${link.workerId} ended a turn with incomplete input provenance without an explicit assignment report]\n\n` +
                  `Unreported assignments in this turn (not marked completed): ${readyIds.join(', ')}.` +
                  (waitingIds.length > 0 ? `\nAssignments still waiting on peers: ${waitingIds.join(', ')}.` : '') +
                  `\nPlease inspect Worker output or request an explicit assignment report before marking it complete.`
                : `[Auto-bridged reminder: Worker ${link.workerId} ended a shared turn covering multiple assignments without explicit per-assignment reports]\n\n` +
                  `Unreported assignments in this turn (not marked completed): ${readyIds.join(', ')}.` +
                  (waitingIds.length > 0 ? `\nAssignments still waiting on peers: ${waitingIds.join(', ')}.` : '') +
                  `\nPlease inspect Worker output or request explicit per-assignment reports before marking them complete.`;
          const reportClientId = hashAutoBridgeId(
            'orca-ab-multi',
            `${params.sessionId}|${readyIds.join(',')}|${turnKey}`,
          );
          let accepted = false;
          let deliveryUnknown = false;
          let reminderDelivered = false;
          let reminderQueuedMessageId: string | undefined;
          try {
            const delivery = await deps.sendAutoBridgeToLead(
              link.leadSessionId,
              reminder,
              link.workerId,
              params.remoteReport,
              reportClientId,
              readyIds[0],
            );
            accepted = delivery.accepted;
            deliveryUnknown = delivery.deliveryUnknown === true;
            reminderDelivered = delivery.delivered === true;
            reminderQueuedMessageId = delivery.queuedMessageId;
          } catch (err) {
            deps.log.warn('orca shared-turn auto-bridge reminder failed', {
              sessionId: params.sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          await withWorkerTransition(link.workerId, async () => {
            try {
              const map = peerLeadAssignments.get(params.sessionId);
              if (accepted) {
                const reminderCoverage: OrcaLeadAssignmentReportCoverage | undefined =
                  reminderDelivered || reminderQueuedMessageId
                    ? {
                        ...(reminderDelivered ? { delivered: true } : {}),
                        ...(reminderQueuedMessageId ? { queuedReportIds: [reminderQueuedMessageId] } : {}),
                      }
                    : undefined;
                if (reminderCoverage) {
                  recordPeerAssignmentReportCoverage(params.sessionId, readyIds, {
                    ...(reminderDelivered ? { delivered: true } : {}),
                    ...(reminderQueuedMessageId ? { queuedMessageId: reminderQueuedMessageId } : {}),
                  });
                }
                for (const id of readyIds) {
                  const currentRec = map?.get(id);
                  if (currentRec && currentRec.status === 'active') currentRec.status = 'reminded';
                  await persistLeadAssignmentSettlement(
                    peerHub,
                    params.sessionId,
                    id,
                    'reminded',
                    undefined,
                    reminderCoverage,
                  );
                }
                readyHandled = true;
                if (orphanedCancelledToRemind.length === 0) markTurnBridged();
              } else if (deliveryUnknown) {
                for (const id of readyIds) {
                  const currentRec = map?.get(id);
                  if (currentRec && currentRec.status === 'active') {
                    currentRec.status = 'delivery_unknown';
                    markPeerLeadReportUncertain(params.sessionId, id);
                    const effective = await persistLeadAssignmentSettlement(
                      peerHub,
                      params.sessionId,
                      id,
                      'delivery_unknown',
                    );
                    if (effective === 'settled') currentRec.status = 'settled';
                  }
                }
                readyHandled = true;
                if (orphanedCancelledToRemind.length === 0) markTurnBridged();
              }
              if (!hasOpenPeerLeadAssignmentForWorker(params.sessionId)) {
                settlePeerPendingReport(params.sessionId, accepted || deliveryUnknown ? link.leadSessionId : undefined);
              }
            } finally {
              releaseReservations(readyIds);
            }
          });
        }
      }
      if (orphanedCancelledToRemind.length > 0) {
        const orphanIds = orphanedCancelledToRemind.map((rec) => rec.assignmentId);
        const orphanReminder =
          `[Auto-bridged reminder: Worker ${link.workerId} cancelled its pending peer question without an explicit assignment report]\n\n` +
          `Unreported assignments with no remaining open peer questions (not marked completed): ${orphanIds.join(', ')}.\n` +
          `Please inspect Worker output or request an explicit assignment report before marking it complete.`;
        const orphanClientId = hashAutoBridgeId(
          'orca-ab-cancel-orphan',
          `${params.sessionId}|${orphanIds.join(',')}|${turnKey}`,
        );
        let accepted = false;
        let deliveryUnknown = false;
        let orphanDelivered = false;
        let orphanQueuedMessageId: string | undefined;
        try {
          const delivery = await deps.sendAutoBridgeToLead(
            link.leadSessionId,
            orphanReminder,
            link.workerId,
            params.remoteReport,
            orphanClientId,
            orphanIds[0],
          );
          accepted = delivery.accepted;
          deliveryUnknown = delivery.deliveryUnknown === true;
          orphanDelivered = delivery.delivered === true;
          orphanQueuedMessageId = delivery.queuedMessageId;
        } catch (err) {
          deps.log.warn('orca cancelled-peer orphan reminder failed', {
            sessionId: params.sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        await withWorkerTransition(link.workerId, async () => {
          try {
            const map = peerLeadAssignments.get(params.sessionId);
            if (accepted) {
              const orphanCoverage: OrcaLeadAssignmentReportCoverage | undefined =
                orphanDelivered || orphanQueuedMessageId
                  ? {
                      ...(orphanDelivered ? { delivered: true } : {}),
                      ...(orphanQueuedMessageId ? { queuedReportIds: [orphanQueuedMessageId] } : {}),
                    }
                  : undefined;
              if (orphanCoverage) {
                recordPeerAssignmentReportCoverage(params.sessionId, orphanIds, {
                  ...(orphanDelivered ? { delivered: true } : {}),
                  ...(orphanQueuedMessageId ? { queuedMessageId: orphanQueuedMessageId } : {}),
                });
              }
              for (const id of orphanIds) {
                const currentRec = map?.get(id);
                if (currentRec && currentRec.status === 'waiting_peer') currentRec.status = 'reminded';
                await persistLeadAssignmentSettlement(
                  peerHub,
                  params.sessionId,
                  id,
                  'reminded',
                  undefined,
                  orphanCoverage,
                );
              }
              if (readyHandled) markTurnBridged();
            } else if (deliveryUnknown) {
              for (const id of orphanIds) {
                const currentRec = map?.get(id);
                if (currentRec && currentRec.status === 'waiting_peer') {
                  currentRec.status = 'delivery_unknown';
                  markPeerLeadReportUncertain(params.sessionId, id);
                  const effective = await persistLeadAssignmentSettlement(
                    peerHub,
                    params.sessionId,
                    id,
                    'delivery_unknown',
                  );
                  if (effective === 'settled') currentRec.status = 'settled';
                }
              }
              if (readyHandled) markTurnBridged();
            }
            if (!hasOpenPeerLeadAssignmentForWorker(params.sessionId)) {
              settlePeerPendingReport(
                params.sessionId,
                accepted || deliveryUnknown || readyHandled ? link.leadSessionId : undefined,
              );
            }
          } finally {
            releaseReservations(orphanIds);
          }
        });
      }
    } finally {
      releaseReservations();
      finishAutoBridgeInFlight();
    }
    await maybeRetryDeferredDoneAcknowledgement();
    return true;
  }

  return {
    dispatchWorkerTask,
    sendToWorker,
    interruptWorker,
    idleWorker,
    archiveWorker,
    completeSettledRemoteWorkerArchive,
    updateWorker,
    resolveWorkerSession,
    listWorkerQueuedMessages,
    updateWorkerQueuedMessage,
    cancelWorkerQueuedMessage,
    mergeWorkerQueuedMessages,
    steerWorkerQueuedMessage,
    moveWorkerQueuedMessage,
    holdWorkerQueuedMessage,
    releaseOwnQueueHold,
    captureWorkerText(sessionId, text, opts) {
      if (text.length === 0) return;
      if (getActivePeerCollabHub()) {
        const prior = peerCapturedText.get(sessionId) ?? '';
        peerCapturedText.set(
          sessionId,
          opts?.isFinal === true ? text.slice(-MAX_CAPTURED_TEXT) : (prior + text).slice(-MAX_CAPTURED_TEXT),
        );
      }
      const state = autoBridge.get(sessionId);
      if (!state?.pending) return;
      state.capturedText =
        opts?.isFinal === true
          ? text.slice(-MAX_CAPTURED_TEXT)
          : (state.capturedText + text).slice(-MAX_CAPTURED_TEXT);
    },
    clearAutoBridgeState(sessionId) {
      clearRuntimeState(sessionId);
    },
    forgetSessionMemoryState(sessionId) {
      forgetLeadDispatchLedger(sessionId);
    },
    getWorkerPendingLeadAssignments(sessionId) {
      const map = peerLeadAssignments.get(sessionId);
      if (!map) return [];
      return [...map.values()].map((rec) => ({ ...rec }));
    },
    restoreWorkerLeadAssignments(sessionId, assignments) {
      const map = new Map<string, PeerLeadAssignmentSnapshot>();
      for (const rec of assignments) {
        map.set(rec.assignmentId, { ...rec });
      }
      if (map.size > 0) peerLeadAssignments.set(sessionId, map);
      else peerLeadAssignments.delete(sessionId);
    },
    captureLocalWorkerReport(sessionId, opts) {
      const peerHub = getActivePeerCollabHub();
      const peerActive = peerHub !== null;
      const state = autoBridge.get(sessionId);
      if (!state && !peerActive) return async () => {};
      const runtime = deps.getLiveSession(sessionId);
      const generation = runtime?.getTurnGeneration?.();
      if (!peerActive && state?.productTerminal && (
        state.productTerminal.runtime !== runtime
        || state.productTerminal.turnGeneration !== generation
      )) return async () => {};

      const capturedDelivered = peerActive
        ? (deps.getActiveTurnDeliveredInputs?.(sessionId, {
            ...(generation !== undefined ? { vendorTurnGeneration: generation } : {}),
          }) ?? null)
        : null;
      const capturedInstanceId =
        capturedDelivered?.sessionInstanceId
        ?? (runtime && 'instanceId' in runtime && typeof runtime.instanceId === 'string'
          ? runtime.instanceId
          : null);
      const capturedTurnGeneration =
        capturedDelivered?.vendorTurnGeneration
        ?? (typeof generation === 'number' ? generation : null);
      const explicitTargetIds = opts?.assignmentIds?.length
        ? [...new Set(opts.assignmentIds.filter(Boolean))]
        : opts?.assignmentId
          ? [opts.assignmentId]
          : [];
      const attributionPromise =
        peerHub && explicitTargetIds.length === 0 && capturedDelivered
          ? peerHub
              .resolveTurnLeadAssignments({
                sessionId,
                deliveredTurn: capturedDelivered,
                maxAttempts: 2,
              })
              .catch(() => ({
                provenanceComplete: false,
                lookupFailed: true,
                enteredLeadAssignmentIds: [],
                resumedLeadAssignmentIds: [],
                participatingLeadAssignmentIds: [],
              }))
          : null;

      let release!: () => void;
      const settled = new Promise<void>(resolve => { release = resolve; });
      if (state) state.reportsInFlight.add(settled);
      let peerFlight = peerSessionReportsInFlight.get(sessionId);
      if (peerActive) {
        if (!peerFlight) {
          peerFlight = new Set();
          peerSessionReportsInFlight.set(sessionId, peerFlight);
        }
        peerFlight.add(settled);
      }
      let finished = false;
      return async (accepted, receipt) => {
        if (finished) return;
        finished = true;
        const isUnknownReceipt =
          receipt?.deliveryUnknown === true
          || (accepted && receipt !== undefined && !receipt.delivered && !receipt.queuedMessageId);
        const isConfirmedReceipt =
          accepted && !isUnknownReceipt && (receipt === undefined || receipt.delivered === true || Boolean(receipt.queuedMessageId));
        if (!peerActive) {
          if (state && accepted && receipt?.delivered) state.deliveredReports += 1;
          else if (state && accepted && receipt?.queuedMessageId) state.queuedReportIds.add(receipt.queuedMessageId);
        } else if (state && isConfirmedReceipt && receipt?.queuedMessageId) {
          state.queuedReportIds.add(receipt.queuedMessageId);
        }
        try {
          if (peerActive && (isConfirmedReceipt || isUnknownReceipt)) {
            const receiptIds = receipt?.assignmentIds?.length
              ? [...new Set(receipt.assignmentIds.filter(Boolean))]
              : receipt?.assignmentId
                ? [receipt.assignmentId]
                : [];
            const resolvedAttribution = attributionPromise ? await attributionPromise : null;
            const lookupUnresolved =
              receiptIds.length === 0
              && explicitTargetIds.length === 0
              && Boolean(capturedDelivered)
              && Boolean(resolvedAttribution?.lookupFailed);
            if (lookupUnresolved && capturedDelivered) {
              const list = peerUnresolvedExplicitReports.get(sessionId) ?? [];
              list.push({
                capturedDelivered,
                sessionInstanceId: capturedInstanceId,
                vendorTurnGeneration: capturedTurnGeneration,
                kind: isConfirmedReceipt ? 'confirmed' : 'unknown',
                ...(isConfirmedReceipt && receipt?.delivered ? { delivered: true } : {}),
                ...(isConfirmedReceipt && receipt?.queuedMessageId
                  ? { queuedMessageId: receipt.queuedMessageId }
                  : {}),
              });
              peerUnresolvedExplicitReports.set(sessionId, list);
            }
            const targetIds = receiptIds.length > 0
              ? receiptIds
              : explicitTargetIds.length > 0
                ? explicitTargetIds
                : resolvedAttribution
                  && !resolvedAttribution.lookupFailed
                  && resolvedAttribution.provenanceComplete
                  && resolvedAttribution.participatingLeadAssignmentIds.length === 1
                  ? resolvedAttribution.participatingLeadAssignmentIds
                  : [];
            if (targetIds.length > 0) {
              const existingMap = peerLeadAssignments.get(sessionId);
              const needsLink = targetIds.some((id) => !existingMap?.has(id));
              const link = needsLink ? await deps.getWorkerLinkBySessionId(sessionId) : null;
              const existingWorkerId = existingMap?.values().next().value?.workerId;
              const existingLeadSessionId = existingMap?.values().next().value?.leadSessionId;
              const transitionWorkerId = link?.workerId ?? existingWorkerId ?? state?.workerId;
              const applyReportSettlement = async () => {
                const hadOpenBefore = hasOpenPeerLeadAssignmentForWorker(sessionId);
                const settledIds: string[] = [];
                const receiptQueuedMessageId = receipt?.queuedMessageId;
                const persistedQueuedStillPresent =
                  isConfirmedReceipt
                  && Boolean(receiptQueuedMessageId)
                  && (!state || state.queuedReportIds.has(receiptQueuedMessageId!));
                const persistedCoverage: OrcaLeadAssignmentReportCoverage | undefined =
                  isConfirmedReceipt
                  && (receipt?.delivered || (persistedQueuedStillPresent && receiptQueuedMessageId))
                    ? {
                        ...(receipt?.delivered ? { delivered: true } : {}),
                        ...(persistedQueuedStillPresent && receiptQueuedMessageId
                          ? { queuedReportIds: [receiptQueuedMessageId] }
                          : {}),
                      }
                    : undefined;
                for (const assignmentId of targetIds) {
                  let rec = peerLeadAssignments.get(sessionId)?.get(assignmentId);
                  if (!rec && link) {
                    rec = ensurePeerLeadAssignment(sessionId, {
                      assignmentId,
                      workerId: link.workerId,
                      leadSessionId: link.leadSessionId,
                    });
                  }
                  if (!rec) continue;
                  if (isConfirmedReceipt) {
                    rec.status = 'settled';
                    settledIds.push(assignmentId);
                    peerLeadErrorSettled.get(sessionId)?.delete(assignmentId);
                    await persistLeadAssignmentSettlement(
                      peerHub,
                      sessionId,
                      assignmentId,
                      'settled',
                      undefined,
                      persistedCoverage,
                    );
                  } else if (isUnknownReceipt && rec.status !== 'settled') {
                    rec.status = 'delivery_unknown';
                    markPeerLeadReportUncertain(sessionId, assignmentId);
                    const effective = await persistLeadAssignmentSettlement(
                      peerHub,
                      sessionId,
                      assignmentId,
                      'delivery_unknown',
                    );
                    if (effective === 'settled') rec.status = 'settled';
                  }
                }
                if (isConfirmedReceipt && (receipt?.delivered || receipt?.queuedMessageId)) {
                  const coverageIds = settledIds.length > 0 ? settledIds : targetIds;
                  if (settledIds.length === 0 && persistedCoverage) {
                    for (const assignmentId of coverageIds) {
                      await persistLeadAssignmentSettlement(
                        peerHub,
                        sessionId,
                        assignmentId,
                        undefined,
                        undefined,
                        persistedCoverage,
                      );
                    }
                  }
                  const queuedStillPresent =
                    Boolean(receipt?.queuedMessageId)
                    && (!state || state.queuedReportIds.has(receipt.queuedMessageId!));
                  recordPeerAssignmentReportCoverage(sessionId, coverageIds, {
                    ...(receipt?.delivered ? { delivered: true } : {}),
                    ...(queuedStillPresent && receipt?.queuedMessageId
                      ? { queuedMessageId: receipt.queuedMessageId }
                      : {}),
                  });
                  if (receipt?.queuedMessageId) {
                    state?.queuedReportIds.delete(receipt.queuedMessageId);
                  }
                }
                if (!hasOpenPeerLeadAssignmentForWorker(sessionId)) {
                  settlePeerPendingReport(
                    sessionId,
                    hadOpenBefore ? (link?.leadSessionId ?? existingLeadSessionId ?? state?.leadSessionId) : undefined,
                  );
                }
              };
              if (transitionWorkerId) {
                await withWorkerTransition(transitionWorkerId, applyReportSettlement);
              } else {
                await applyReportSettlement();
              }
            }
          }
          if (state) {
            await withWorkerTransition(state.workerId, async () => {
              if (accepted && (autoBridge.get(sessionId) === state
                || findProvisionalPrevious(sessionId, state))) {
                if (!peerActive || isConfirmedReceipt || isUnknownReceipt) {
                  settlePendingReport(state);
                }
              }
            });
          }
        } finally {
          if (state) {
            state.reportsInFlight.delete(settled);
            if (
              peerActive
              && !state.pending
              && state.queuedReportIds.size === 0
              && state.reportsInFlight.size === 0
              && autoBridge.get(sessionId) === state
              && !hasOpenPeerLeadAssignmentForWorker(sessionId)
            ) {
              autoBridge.delete(sessionId);
            }
          }
          peerFlight?.delete(settled);
          if (peerFlight && peerFlight.size === 0 && peerSessionReportsInFlight.get(sessionId) === peerFlight) {
            peerSessionReportsInFlight.delete(sessionId);
          }
          release();
        }
      };
    },
    workerReportWithdrawalStanding(sessionId, queuedMessageId, liveQueuedReports) {
      return evaluateWithdrawalStanding(sessionId, queuedMessageId, liveQueuedReports);
    },
    async resolveWorkerReportWithdrawalStanding(sessionId, queuedMessageId, liveQueuedReports) {
      const peerHub = getActivePeerCollabHub();
      if (!peerHub) {
        return evaluateWithdrawalStanding(sessionId, queuedMessageId, liveQueuedReports);
      }
      if (peerHub.getLeadAssignmentReportCoverage) {
        try {
          const persisted = await peerHub.getLeadAssignmentReportCoverage({ sessionId });
          hydratePeerReportCoverageFromPersisted(sessionId, persisted, liveQueuedReports);
        } catch (err) {
          deps.log.warn('orca lead assignment report coverage lookup failed', {
            sessionId,
            queuedMessageId,
            err: err instanceof Error ? err.message : String(err),
          });
          return 'last';
        }
      }
      return evaluateWithdrawalStanding(sessionId, queuedMessageId, liveQueuedReports);
    },
    forgetWorkerQueuedReports(sessionId, queuedMessageIds) {
      const state = autoBridge.get(sessionId);
      if (state) {
        for (const id of queuedMessageIds) state.queuedReportIds.delete(id);
      }
      const peerBuckets = peerReportCoverage.get(sessionId);
      if (!peerBuckets) return;
      for (const id of queuedMessageIds) {
        let matchedAssignments: Set<string> | undefined;
        for (const [assignmentId, bucket] of peerBuckets.entries()) {
          if (!bucket.queuedReportIds.delete(id)) continue;
          matchedAssignments ??= new Set();
          matchedAssignments.add(assignmentId);
          if (
            bucket.deliveredReports === 0
            && !bucket.persistedDelivered
            && bucket.queuedReportIds.size === 0
          ) {
            peerBuckets.delete(assignmentId);
          }
        }
        if (matchedAssignments) {
          let forgotten = peerForgottenReportAssignments.get(sessionId);
          if (!forgotten) {
            forgotten = new Map();
            peerForgottenReportAssignments.set(sessionId, forgotten);
          }
          const existing = forgotten.get(id);
          if (existing) {
            for (const assignmentId of matchedAssignments) existing.add(assignmentId);
          } else {
            forgotten.set(id, matchedAssignments);
            if (forgotten.size > MAX_FORGOTTEN_PEER_REPORT_ASSIGNMENTS) {
              const oldestKey = forgotten.keys().next().value;
              if (oldestKey !== undefined) forgotten.delete(oldestKey);
            }
          }
        }
      }
      if (peerBuckets.size === 0) peerReportCoverage.delete(sessionId);
    },
    adoptWorkerQueuedReport(sessionId, queuedMessageId, absorbedQueuedMessageIds) {
      autoBridge.get(sessionId)?.queuedReportIds.add(queuedMessageId);
      const forgotten = peerForgottenReportAssignments.get(sessionId);
      const peerBuckets = peerReportCoverage.get(sessionId);
      const targetAssignments = new Set<string>();
      if (absorbedQueuedMessageIds && absorbedQueuedMessageIds.length > 0) {
        for (const absorbedId of absorbedQueuedMessageIds) {
          const remembered = forgotten?.get(absorbedId);
          if (remembered) {
            for (const assignmentId of remembered) targetAssignments.add(assignmentId);
            forgotten?.delete(absorbedId);
          }
          if (peerBuckets) {
            for (const [assignmentId, bucket] of peerBuckets.entries()) {
              if (bucket.queuedReportIds.delete(absorbedId)) {
                targetAssignments.add(assignmentId);
              }
            }
          }
        }
        if (forgotten && forgotten.size === 0) {
          peerForgottenReportAssignments.delete(sessionId);
        }
      } else if (forgotten && forgotten.size > 0) {
        const keys = [...forgotten.keys()];
        const lastKey = keys[keys.length - 1]!;
        const remembered = forgotten.get(lastKey);
        if (remembered) {
          for (const assignmentId of remembered) targetAssignments.add(assignmentId);
        }
        forgotten.delete(lastKey);
        if (forgotten.size === 0) peerForgottenReportAssignments.delete(sessionId);
      }
      if (targetAssignments.size > 0) {
        const assignmentList = [...targetAssignments];
        const removedIds = absorbedQueuedMessageIds?.filter((id) => id && id !== queuedMessageId);
        recordPeerAssignmentReportCoverage(sessionId, assignmentList, { queuedMessageId });
        const peerHub = getActivePeerCollabHub();
        if (peerHub?.recordLeadAssignmentSettlement) {
          return (async () => {
            for (const assignmentId of assignmentList) {
              await persistLeadAssignmentSettlement(
                peerHub,
                sessionId,
                assignmentId,
                undefined,
                undefined,
                { queuedReportIds: [queuedMessageId] },
                removedIds,
              );
            }
          })();
        }
      }
    },
    async settleReportedWorker(capture, commit) {
      const link = await deps.getWorkerLinkBySessionId(capture.sessionId);
      if (!link) return;
      await withWorkerTransition(link.workerId, async () => {
        const ownsReport = !!capture.autoBridgeIdentity
          && autoBridge.get(capture.sessionId) === capture.autoBridgeIdentity;
        if (commit) {
          if (!await commit(ownsReport) || !ownsReport) return;
        } else {
          if (!ownsReport) return;
          await deps.updateWorkerStatus(link.workerId, 'done');
        }
        clearRuntimeState(capture.sessionId);
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      });
    },
    hasPendingWorkerReports,
    hasPendingWorkerReport: (workerSessionId) =>
      autoBridge.get(workerSessionId)?.pending === true
      || hasOpenPeerLeadAssignmentForWorker(workerSessionId),
    restoreWorkerPendingReport(sessionId, input) {
      if (autoBridge.has(sessionId)) return;
      const state = setPending(sessionId, input);
      state.ready = true;
      state.retryAfterRejectedDelivery = true;
    },
    async prepareRestoredLeadDispatchAcceptance(sessionId, item) {
      if (item.origin?.kind !== 'orca' || item.orcaReportDelivery
        || item.origin.autoBridge || item.origin.followUpEvent) return undefined;
      const senderSessionId = item.origin.senderSessionId;
      if (!senderSessionId) return undefined;
      const link = await deps.getWorkerLinkBySessionId(sessionId);
      if (!link || link.leadSessionId !== senderSessionId) return undefined;
      const workers = await deps.listWorkersByLead(link.leadSessionId);
      const worker = workers.find(candidate =>
        candidate.id === link.workerId && candidate.sessionId === sessionId
        && candidate.teamId === link.teamId);
      if (!worker) return undefined;
      const lifecycle = createWorkerDispatchAcceptance(worker, link);
      return {
        accepted: lifecycle.onAccepted,
        rollback: lifecycle.rollbackAccepted,
        commit: lifecycle.commitAccepted,
      };
    },
    captureWorkerTerminalTurn,
    noteWorkerProductTerminal,

    async handleWorkerTurnStarted(sessionId) {
      const link = await deps.getWorkerLinkBySessionId(sessionId);
      if (!link) return;

      await withWorkerTransition(link.workerId, async () => {
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        if (!worker || worker.status === 'running') return;

        await deps.updateWorkerStatus(link.workerId, 'running');
        deps.broadcastOrcaWorkerChanged(link.leadSessionId);
      });
      deferredDoneAcknowledgements.delete(link.workerId);
    },
    async handleWorkerRejectedInput(params) {
      const link = await deps.getWorkerLinkBySessionId(params.sessionId);
      if (!link) return;
      let shouldNotify = false;
      await withWorkerTransition(link.workerId, async () => {
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        if (!worker || worker.status === 'running') return;
        shouldNotify = true;
        if (worker.status !== 'error') {
          await deps.updateWorkerStatus(link.workerId, 'error');
          deps.broadcastOrcaWorkerChanged(link.leadSessionId);
        }
      });
      if (!shouldNotify) return;
      const errorText = params.error?.trim() || 'Worker queued input could not start.';
      const hint = workerRouteFailureHint(errorText);
      const detail = hint ? `${hint}\n\n${errorText}` : errorText;
      const hostNote = params.location === 'active-turn'
        ? `(Host note: message ${params.clientId} was saved in Worker ${params.sessionId}'s history, but startup failed before the turn could run. ` +
          `Its status is now error. Fix or switch the Worker route (e.g. set_worker_runtime) and retry or continue via send_to_worker. ${WORKER_ACP_SWITCH_HINT})`
        : `(Host note: queued message ${params.clientId} is still at the head of Worker ${params.sessionId}'s queue and was not delivered. ` +
          `Its status is now error. Fix or switch the Worker route (e.g. set_worker_runtime) and retry or withdraw queued message ${params.clientId} before sending duplicate work. ${WORKER_ACP_SWITCH_HINT})`;
      const report =
        `${ORCA_AUTO_BRIDGE_FAILURE_HEADER}\n\n` +
        `${detail}\n\n` +
        hostNote;
      try {
        await deps.sendAutoBridgeToLead(
          link.leadSessionId,
          report,
          link.workerId,
          undefined,
          `orca-blocked:${params.clientId}`,
        );
      } catch (err) {
        deps.log.warn('orca blocked input notice to lead failed', {
          sessionId: params.sessionId,
          workerId: link.workerId,
          clientId: params.clientId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    },
    async handleWorkerTerminalTurn(params) {
      const capture =
        params.capture?.sessionId === params.sessionId
          ? params.capture
          : captureWorkerTerminalTurn(params.sessionId);
      noteWorkerProductTerminal(capture);
      let manualInterruptOwnership = capture.manualInterrupt;
      const autoBridgeAtEntry = capture.autoBridgeIdentity;
      const ownsRuntime = () => {
        if (capture.runtime === undefined) return true;
        const live = deps.getLiveSession(params.sessionId);
        if (capture.runtime === null) return !live;
        if (live && live !== capture.runtime) return false;
        return capture.runtime.getTurnGeneration?.() === capture.turnGeneration;
      };
      const link = await deps.getWorkerLinkBySessionId(params.sessionId);
      if (!link) return;

      const peerHub = getActivePeerCollabHub();
      if (peerHub) {
        const handled = await handlePeerCollabWorkerTerminalTurn({
          peerHub,
          params,
          capture,
          link,
          manualInterruptOwnership,
          ownsRuntime,
        });
        if (handled) return;
      }

      let retryAcknowledgeDone = false;
      let retryWriter: WorkerLifecycleWriter | undefined;
      let retryAuthority: (() => Promise<void>) | undefined;
      let manualInterruptSuppressed = false;
      for (;;) {
        const workers = await deps.listWorkersByLead(link.leadSessionId);
        const worker = workers.find((item) => item.id === link.workerId);
        let staleTerminal = false;
        let completionState: AutoBridgeState | undefined;
        let provisionalWait:
          | {
              settlement: Promise<ProvisionalDispatchSettlement>;
              capturedIdentity: 'previous' | 'current';
            }
          | undefined;
        await withWorkerTransition(link.workerId, async () => {
          const currentAutoBridge = autoBridge.get(params.sessionId) ?? null;
          const currentManualInterrupt = deps.getManualInterrupt(params.sessionId);
          const previous = findProvisionalPrevious(params.sessionId, autoBridgeAtEntry);
          if (previous && manualInterruptOwnership === previous.previousManualInterrupt) {
            provisionalWait = { settlement: previous.settlement, capturedIdentity: 'previous' };
            return;
          }
          const provisional = provisionalDispatches.get(params.sessionId);
          if (provisional) {
            if (
              autoBridgeAtEntry === provisional.currentPending &&
              manualInterruptOwnership === currentManualInterrupt
            ) {
              provisionalWait = {
                settlement: provisional.settlement,
                capturedIdentity: 'current',
              };
              return;
            }
          }

          if (currentAutoBridge !== autoBridgeAtEntry) {
            staleTerminal = true;
            return;
          }
          if (!ownsRuntime()) {
            const state = autoBridge.get(params.sessionId);
            if (state?.pending && !manualInterruptOwnership) completionState = state;
            else if (state) deletePendingReport(params.sessionId);
            return;
          }
          if (currentManualInterrupt !== manualInterruptOwnership) {
            staleTerminal = true;
            return;
          }
          if (!worker) {
            deferredDoneAcknowledgements.delete(link.workerId);
            clearRuntimeState(params.sessionId);
            return;
          }

          const state = autoBridge.get(params.sessionId);
          if (worker.status === 'done' || worker.status === 'error' || worker.status === 'idle') {
            if (state?.pending && (state.terminalObserved || state.retryAfterRejectedDelivery)) {
              completionState = state;
              return;
            }
            retryWriter = deferredDoneAcknowledgements.get(link.workerId)?.writer;
            retryAuthority = deferredDoneAcknowledgements.get(link.workerId)?.assertDeliveryCurrent;
            retryAcknowledgeDone =
              worker.status === 'done' && deferredDoneAcknowledgements.delete(link.workerId);
            clearRuntimeState(params.sessionId);
            return;
          }

          if (manualInterruptOwnership) {
            await deps.markWorkerIdle(link.workerId);
            deps.broadcastOrcaWorkerChanged(link.leadSessionId);
            clearRuntimeState(params.sessionId);
            manualInterruptSuppressed = true;
            return;
          }

          await deps.updateWorkerStatus(link.workerId, params.status);
          if (state) state.terminalObserved = true;
          deps.broadcastOrcaWorkerChanged(link.leadSessionId);
          if (state && !state.pending) clearRuntimeState(params.sessionId);
          else completionState = state;
        });

        if (provisionalWait) {
          const settlement = await provisionalWait.settlement;
          if (
            provisionalWait.capturedIdentity === 'previous' &&
            settlement.outcome === 'rolled-back'
          ) {
            manualInterruptOwnership = settlement.manualInterrupt;
            continue;
          }
          if (
            provisionalWait.capturedIdentity === 'current' &&
            settlement.outcome === 'committed'
          ) {
            continue;
          }
          return;
        }
        if (staleTerminal) return;
        if (completionState) {
          const sourceMessageClientId = params.sourceMessageClientId ?? capture.sourceMessageClientId;
          await bridgeWorkerCompletion(
            params.sessionId,
            sourceMessageClientId ? { ...params, sourceMessageClientId } : params,
            completionState,
          );
          await withWorkerTransition(link.workerId, async () => {
            if (completionState && autoBridge.get(params.sessionId) === completionState && !completionState.pending) {
              if (ownsRuntime()) clearRuntimeState(params.sessionId);
              else deletePendingReport(params.sessionId);
            }
          });
        }
        break;
      }

      if (manualInterruptSuppressed && manualInterruptOwnership) {
        deps.log.info('worker manual interrupt: suppressed auto-bridge', {
          workerId: link.workerId,
          leadSessionId: link.leadSessionId,
          sessionId: params.sessionId,
          reason: manualInterruptOwnership.reason,
          status: params.status,
        });
      }
      if (!retryAcknowledgeDone) return;
      await runDeferredDoneAcknowledgementRetry(link, retryAuthority, retryWriter);
    },
  };
}
