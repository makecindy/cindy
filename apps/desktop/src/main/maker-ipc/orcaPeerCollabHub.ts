import { randomUUID } from 'node:crypto';
import type {
  OrcaBoardCallerRole,
  OrcaBoardChangeEvent,
  OrcaBoardDeltaResponse,
  OrcaBoardErrorResponse,
  OrcaBoardLinkView,
  OrcaBoardLiveQueueEntry,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardLiveQueueResponse,
  OrcaBoardLiveReviewNoticeEntry,
  OrcaBoardMessageDetailResponse,
  OrcaBoardMessageSummary,
  OrcaBoardPageCursor,
  OrcaBoardPairRef,
  OrcaBoardPendingReviewItem,
  OrcaBoardPendingReviewsResponse,
  OrcaBoardReviewNoticePairSummary,
  OrcaBoardSnapshotResponse,
} from '@cindy/maker-shared/orca-peer-board-sync';
import {
  ORCA_PEER_CLOSURE_NOTICE_PREFIXES,
  ORCA_PEER_HOST_NOTICE_PREFIXES,
  isOrcaPeerDeliveryItem,
  isUncertainIsolatedQueueItem,
  isUncertainPeerDeliveryItem,
  resolveOrcaPeerClosureNoticeClientId,
  resolveOrcaPeerHostNoticeClientId,
  resolveOrcaReviewNoticeClientId,
  type AgentInputQueuedMessage,
  type OrcaPeerMessageKind,
} from '../../shared/agentInputQueue.js';
import {
  readOrcaTxMaxChangeSeqByTeam,
  type OrcaLeadAssignmentReportCoverage,
  type OrcaLeadAssignmentSettlementState,
  type OrcaLinkExpectedState,
  type OrcaLinkPreconditionConflict,
  type OrcaPeerCollabStore,
  type OrcaReviewNoticeDeliveryState,
  type OrcaReviewNoticeRecipientRole,
  type OrcaReviewNoticeStoredReceipt,
  type OrcaTeamLinkDecisionSource,
  type OrcaTeamLinkRecord,
  type OrcaTeamMessageChannelKind,
  type OrcaTeamMessageDeliveryMode,
  type OrcaTeamMessageRecord,
} from '../localDb/orcaPeerCollabStore.js';
import {
  resolveOrcaPeerCollabEnvMode,
  type OrcaPeerCollabDisableEpochState,
} from '../maker-host/orcaPeerCollabSettingsCore.js';
import {
  getActiveTeamByLead,
  getTeamById,
  getTeamByWorkerSession,
  listWorkersByTeamIncludingArchived,
} from '../localDb/orcaTeamStore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { DispatchOrcaInterAgentMessageResult } from './orcaInterAgentDispatcher.js';
import { isOrcaPeerCollabEnabled } from './orcaPeerCollabMode.js';
import {
  evaluateOrcaTurnAttribution,
  resolveEnteredLeadAssignmentIds,
  type ActiveTurnDeliveredSnapshot,
  type ExplicitTurnReply,
} from './orcaTurnAttribution.js';

export interface OrcaPeerTeamMemberContext {
  teamId: string;
  teamStatus?: string;
  leadSessionId: string;
  role: 'lead' | 'worker';
  workerId?: string;
  workerLabel?: string;
  workerStatus?: string;
  archived?: boolean;
  isRemote?: boolean;
  supportsPeerCollab?: boolean;
}

export interface OrcaPeerTeamRosterWorker {
  workerId: string;
  sessionId: string;
  label: string;
  status: string;
  archived?: boolean;
  isRemote: boolean;
  supportsPeerCollab: boolean;
}

export interface OrcaPeerTeamRoster {
  teamId: string;
  leadSessionId: string;
  status: string;
  workers: OrcaPeerTeamRosterWorker[];
}

export interface OrcaPeerVoidNotice {
  teamId: string;
  messageId: string;
  senderSessionId: string;
  recipientSessionId: string;
  reasonCode: string;
  reasonMessage: string;
}

export interface OrcaPeerHostNoticeParams {
  targetSessionId: string;
  targetRole?: 'lead' | 'worker';
  clientId: string;
  rawContent: string;
  agentText: string;
  senderLabel: string;
  senderSessionId?: string;
  workerId?: string;
  context: string;
}

export interface OrcaReviewNoticeRecipientReceipt {
  recipient: OrcaReviewNoticeRecipientRole;
  targetSessionId: string;
  clientId: string;
  state: OrcaReviewNoticeDeliveryState;
  queuePosition: number | null;
  held?: boolean;
  deduplicated: boolean;
  errorCode: string | null;
  updatedAt: number | null;
}

export interface OrcaPendingReviewNoticeResult {
  reviewKey: string;
  reportId: string;
  reportMessageId: string;
  correctionId: string;
  correctsMessageId: string | null;
  summary: string;
  lead: OrcaReviewNoticeRecipientReceipt;
  reporter: OrcaReviewNoticeRecipientReceipt;
}

export interface OrcaPeerPendingReportReview {
  report: OrcaTeamMessageRecord;
  pendingCorrections: OrcaTeamMessageRecord[];
  resolvedByReportId: string | null;
  receiptsByCorrectionId?: Record<
    string,
    {
      lead: OrcaReviewNoticeRecipientReceipt;
      reporter: OrcaReviewNoticeRecipientReceipt;
    }
  >;
}

export interface OrcaWorkerTurnPeerEvaluation {
  enabled: boolean;
  enteredLeadAssignmentIds: string[];
  resumedLeadAssignmentIds: string[];
  waitingLeadAssignmentIds: string[];
  uncertainLeadAssignmentIds: string[];
  selfCancelledLeadAssignmentIds?: string[];
  suppressedReaskQuestionIds: string[];
  notifiedMissingReplyQuestionIds: string[];
  notifiedMutualWaitKeys: string[];
  isPurePeerTurn: boolean;
  persistedAssignmentSettlements?: Record<string, OrcaLeadAssignmentSettlementState>;
  persistedAssignmentReportCoverage?: Record<string, OrcaLeadAssignmentReportCoverage>;
}

export interface OrcaPeerCollabStartupRecoveryResult {
  enabled: boolean;
  teamIds: string[];
  restoredSessions: string[];
  resumedSessions: string[];
  notifiedVoidMessageIds: string[];
  notifiedReviewKeys: string[];
  reviewNoticeReceipts: OrcaPendingReviewNoticeResult[];
  notifiedWaitKeys: string[];
  notifiedMutualWaitKeys: string[];
}

export interface OrcaPeerHotOffResult {
  voidedMessages: OrcaTeamMessageRecord[];
  notifiedWaitQuestionIds: string[];
}

export interface OrcaPeerOwnQueuedMessageView {
  messageId: string;
  requestId: string;
  position: number;
  status: string;
  revision: number;
  assignmentId?: string | null;
  body: string;
  editable: boolean;
  cancellable: boolean;
  mergeable: boolean;
  consuming: boolean;
  uncertain: boolean;
}

export interface OrcaPeerCollabHubDeps {
  store: OrcaPeerCollabStore;
  isEnabled?: () => boolean;
  resolveTeamContext: (sessionId: string) => Promise<OrcaPeerTeamMemberContext | null>;
  resolveTeamById: (teamId: string) => Promise<OrcaPeerTeamRoster | null>;
  getCoordinator: () => AgentInputCoordinator | null;
  dispatchPeerMessage: (params: {
    targetSessionId: string;
    senderSessionId: string;
    senderWorkerId?: string;
    senderLabel: string;
    messageId: string;
    linkEpoch: number;
    messageKind: OrcaPeerMessageKind;
    expectsReply: boolean;
    replyToMessageIds?: string[];
    correctsMessageId?: string;
    assignmentId?: string | null;
    body: string;
    delivery: OrcaTeamMessageDeliveryMode;
  }) => Promise<DispatchOrcaInterAgentMessageResult>;
  awaitQueuePersistence?: (sessionId: string) => Promise<void>;
  notifyVoidedMessages?: (notices: OrcaPeerVoidNotice[]) => void | Promise<void>;
  dispatchHostNotice?: (params: OrcaPeerHostNoticeParams) => Promise<DispatchOrcaInterAgentMessageResult>;
  isSessionWorking?: (sessionId: string) => boolean;
  resumeWorkerQueueForRecovery?: (sessionId: string) => boolean;
  isActiveContext?: () => boolean;
  getAccountScopeId?: () => string | null;
  getDisableEpoch?: () => number;
  getDisableEpochState?: () => OrcaPeerCollabDisableEpochState;
  getEnvMode?: () => 'on' | 'off' | 'unset';
  onBoardChanged?: (event: OrcaBoardChangeEvent) => void;
  pendingConfirmationRetryMs?: number;
  now?: () => number;
}

export type OrcaPeerAuthVerdict =
  | { allowed: true }
  | { allowed: false; errorCode: 'NOT_AUTHORIZED'; message: string };

export interface OrcaPeerCollabHub {
  isEnabled(): boolean;
  setTeamLinks(params: {
    teamId: string;
    actor: OrcaTeamLinkDecisionSource;
    changes: Array<{
      memberASessionId: string;
      memberBSessionId: string;
      action: 'connect' | 'disconnect';
      expectedLink?: OrcaLinkExpectedState;
      expectedVoidableMessageIds?: string[];
      expectedUncertainMessageIds?: string[];
    }>;
    assertWrite?: () => void;
  }): Promise<
    | {
        ok: true;
        links: OrcaTeamLinkRecord[];
        voidedMessages: OrcaTeamMessageRecord[];
        preconditionsEnforced?: boolean;
      }
    | {
        ok: false;
        errorCode: string;
        message: string;
        lockedPair?: [string, string];
        conflicts?: OrcaLinkPreconditionConflict[];
      }
  >;
  listTeamLinks(params: {
    teamId: string;
    memberSessionId?: string;
    activeOnly?: boolean;
  }): Promise<{ ok: true; links: OrcaTeamLinkRecord[] } | { ok: false; errorCode: string; message: string; links: [] }>;
  sendPeerMessage(params: {
    teamId?: string;
    senderSessionId: string;
    recipientSessionId: string;
    requestId: string;
    messageKind?: OrcaPeerMessageKind;
    expectsReply?: boolean;
    replyToMessageId?: string;
    replyToMessageIds?: string[];
    correctsMessageId?: string;
    assignmentId?: string | null;
    body: string;
    delivery?: OrcaTeamMessageDeliveryMode;
  }): Promise<
    | {
        ok: true;
        deduplicated: boolean;
        message: OrcaTeamMessageRecord;
        effectiveMessage: OrcaTeamMessageRecord;
        dispatchMode?: 'dispatched' | 'queued' | 'steered';
        steerFallbackReason?: string;
      }
    | {
        ok: false;
        deduplicated?: boolean;
        retryable?: boolean;
        errorCode: string;
        message: string;
        record?: OrcaTeamMessageRecord;
        effectiveMessage?: OrcaTeamMessageRecord;
        existingMessage?: OrcaTeamMessageRecord;
      }
  >;
  recordLeadReportAdoption(params: {
    teamId: string;
    reporterSessionId: string;
    leadSessionId: string;
    reportId: string;
    adoptedMessageIds: string[];
    correctsMessageId?: string;
    summary?: string;
  }): Promise<
    | { ok: true; deduplicated: boolean; message: OrcaTeamMessageRecord }
    | { ok: false; errorCode: string; message: string; existingMessage?: OrcaTeamMessageRecord }
  >;
  getLeadReportAdoption(params: {
    teamId: string;
    reportId: string;
    reporterSessionId?: string;
  }): Promise<{
    ok: boolean;
    errorCode?: string;
    report: OrcaTeamMessageRecord | null;
    adoptedMessages: OrcaTeamMessageRecord[];
    correctionsByAdoptedId: Record<string, OrcaTeamMessageRecord[]>;
  }>;
  getPeerQueueStatus(params: {
    callerSessionId: string;
    targetSessionId: string;
  }): Promise<
    | {
        ok: true;
        targetSessionId: string;
        totalQueuedCount: number;
        ownQueuedCount: number;
        otherQueuedCount: number;
        ownMessages: OrcaPeerOwnQueuedMessageView[];
      }
    | { ok: false; errorCode: string; message: string }
  >;
  editPeerQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    messageId: string;
    body: string;
    expectedRevision?: number;
  }): Promise<
    | { ok: true; message: OrcaTeamMessageRecord }
    | { ok: false; errorCode: string; message: string; record?: OrcaTeamMessageRecord }
  >;
  cancelPeerQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    messageId: string;
  }): Promise<
    | { ok: true; message: OrcaTeamMessageRecord }
    | { ok: false; errorCode: string; message: string; record?: OrcaTeamMessageRecord }
  >;
  mergePeerQueuedMessages(params: {
    callerSessionId: string;
    targetSessionId: string;
    messageIds: string[];
    mergedBody: string;
  }): Promise<
    | { ok: true; survivor: OrcaTeamMessageRecord; absorbed: OrcaTeamMessageRecord[] }
    | { ok: false; errorCode: string; message: string }
  >;
  verifyRestoredPeerQueueItems(
    sessionId: string,
    items: readonly AgentInputQueuedMessage[],
  ): Promise<Map<string, { action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'keep'; uncertain?: true }>>;
  validatePeerDequeue(
    sessionId: string,
    item: AgentInputQueuedMessage,
    mode: 'turn' | 'steer',
  ): Promise<{ action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string }>;
  confirmPeerMessageDelivered(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    mode: 'turn' | 'steer' | 'reconcile';
  }): Promise<void>;
  markPeerMessageUncertain(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    errorCode?: string;
    errorMessage?: string;
  }): Promise<void>;
  reclaimUnconsumedPeerSteer(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
  }): Promise<void>;
  reconcileUndispatchedPeerMessage(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
  }): Promise<void>;
  flushPendingVoidNotices(params?: {
    teamId?: string;
    limit?: number;
  }): Promise<{ notifiedMessageIds: string[] }>;
  handleWorkerArchivedOrRemoved(params: {
    teamId?: string;
    workerSessionId: string;
    reasonCode?: string;
    reasonMessage?: string;
  }): Promise<{ voidedMessages: OrcaTeamMessageRecord[] }>;
  listTeamMessages(params: {
    teamId: string;
    callerSessionId: string;
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
    summaryMaxChars?: number;
  }): Promise<
    | { ok: true; messages: OrcaTeamMessageRecord[] }
    | { ok: false; errorCode: string; message: string; messages: [] }
  >;
  getTeamMessageDetail(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
  }): Promise<
    | { ok: true; message: OrcaTeamMessageRecord }
    | { ok: false; errorCode: string; message: string; record?: OrcaTeamMessageRecord }
  >;
  listPendingReportReviews(params: {
    teamId: string;
    reportId?: string;
  }): Promise<{ ok: boolean; errorCode?: string; reviews: OrcaPeerPendingReportReview[] }>;
  flushPendingReviewNotices(params?: {
    teamId?: string;
  }): Promise<{ notifiedReviewKeys: string[]; receipts: OrcaPendingReviewNoticeResult[] }>;
  resolveTurnLeadAssignments(params: {
    sessionId: string;
    deliveredTurn: ActiveTurnDeliveredSnapshot | null;
    teamId?: string;
    maxAttempts?: number;
  }): Promise<{
    provenanceComplete: boolean;
    lookupFailed: boolean;
    enteredLeadAssignmentIds: string[];
    resumedLeadAssignmentIds: string[];
    participatingLeadAssignmentIds: string[];
  }>;
  evaluateWorkerTurnPeerState(params: {
    sessionId: string;
    deliveredTurn?: ActiveTurnDeliveredSnapshot | null;
    finalText: string;
    status: 'done' | 'error';
    turnKey?: string;
  }): Promise<OrcaWorkerTurnPeerEvaluation>;
  recordLeadAssignmentSettlement?(params: {
    sessionId: string;
    assignmentId: string;
    settlement?: OrcaLeadAssignmentSettlementState | null;
    onlyIfCurrent?: OrcaLeadAssignmentSettlementState;
    reportCoverage?: OrcaLeadAssignmentReportCoverage;
    removeQueuedReportIds?: readonly string[];
  }): Promise<OrcaLeadAssignmentSettlementState | null>;
  getLeadAssignmentReportCoverage?(params: {
    sessionId: string;
    assignmentIds?: readonly string[];
  }): Promise<Record<string, OrcaLeadAssignmentReportCoverage>>;
  recoverPeerCollabOnStartup(params?: {
    teamId?: string;
    assertWrite?: () => void;
  }): Promise<OrcaPeerCollabStartupRecoveryResult>;
  reconcileMissedDisableOnTakeover(params?: {
    teamId?: string;
    strict?: boolean;
    assertWrite?: () => void;
  }): Promise<{ reconciledTeams: string[]; voidedMessageIds: string[] }>;
  reconcileDiscardedPeerMessage(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    messageIds?: readonly string[];
  }): Promise<void>;
  reconcileDiscardedReviewNotice(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    errorCode?: string;
  }): Promise<void>;
  handlePeerCollabHotDisabled(params: {
    teamId: string;
    advanceDisableEpoch?: number;
    assertWrite?: () => void;
  }): Promise<OrcaPeerHotOffResult>;
  authorizeSessionQueueRead(targetSessionId: string, callerSessionId?: string): Promise<OrcaPeerAuthVerdict>;
  authorizeOrdinarySessionSend(targetSessionId: string, callerSessionId?: string): Promise<OrcaPeerAuthVerdict>;
  getBoardIdentity(): { hostInstanceId: string; syncEpoch: number; accountScopeId: string };
  getBoardSnapshot(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
    beforeCursor?: OrcaBoardPageCursor;
    summaryMaxChars?: number;
    includeLinks?: boolean;
    includeLiveQueue?: boolean;
    includeDisconnectPreview?: boolean;
    disconnectPreviewPairs?: OrcaBoardPairRef[];
  }): Promise<OrcaBoardSnapshotResponse | OrcaBoardErrorResponse>;
  syncBoardDelta(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
    afterSeq: number;
    accountScopeId?: string;
    hostInstanceId?: string;
    dbInstanceId?: string;
    syncEpoch?: number;
    teamCreatedAt?: number;
    boardEpoch?: number;
    channelKind?: OrcaTeamMessageChannelKind;
    cursorChannelKind?: OrcaTeamMessageChannelKind | null;
    limit?: number;
    summaryMaxChars?: number;
    includeLinks?: boolean;
  }): Promise<OrcaBoardDeltaResponse | OrcaBoardErrorResponse>;
  getBoardLiveQueueState(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
  }): Promise<OrcaBoardLiveQueueResponse | OrcaBoardErrorResponse>;
  getBoardMessageDetail(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
  }): Promise<OrcaBoardMessageDetailResponse | OrcaBoardErrorResponse>;
  listAuthorizedPendingReportReviews(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
  }): Promise<OrcaBoardPendingReviewsResponse | OrcaBoardErrorResponse>;
  notifyQueueSessionChanged(sessionId: string): Promise<void>;
  notifyPeerCollabEnabledChanged(
    enabled: boolean,
    assertWrite?: () => void,
  ): Promise<{
    enabled: boolean;
    syncEpoch: number;
    recoveredTeams: string[];
    disabledTeams: string[];
  }>;
  resetTransientState(): void;
  dispose(): void;
}

function isWorkerActiveStatus(status: string | undefined, archived?: boolean): boolean {
  return archived !== true && status !== 'archived' && status !== 'closed' && status !== 'deleted';
}

function parseReviewNoticeClientId(
  clientId: string,
): { reportMessageId: string; correctionId: string; recipient: OrcaReviewNoticeRecipientRole } | null {
  if (!clientId.startsWith('orca-peer-review:')) return null;
  const parts = clientId.split(':');
  if (parts.length !== 4) return null;
  const reportMessageId = parts[1]?.trim();
  const correctionId = parts[2]?.trim();
  const recipient = parts[3];
  if (!reportMessageId || !correctionId) return null;
  if (recipient !== 'lead' && recipient !== 'reporter') return null;
  return { reportMessageId, correctionId, recipient };
}

function normalizeReplyIds(single?: string, list?: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of [...(single ? [single] : []), ...(list ?? [])]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function peerMessageIdOf(item: AgentInputQueuedMessage): string {
  return item.orcaPeerDelivery?.teamMessageId ?? item.clientId;
}

const REVIEW_NOTICE_SUMMARY_MAX_CHARS = 160;

function formatBoundedReviewSummary(raw: string, maxChars = REVIEW_NOTICE_SUMMARY_MAX_CHARS): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '(empty)';
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`;
}

function isInvalidatedPeerMessageStatus(status: string): boolean {
  return status === 'cancelled' || status === 'merged' || status === 'voided_disconnected';
}

function peerRawBodyOf(item: AgentInputQueuedMessage): string {
  if (item.origin?.kind === 'orca' && typeof item.origin.displayText === 'string') {
    return item.origin.displayText;
  }
  return item.text;
}

export function createOrcaPeerCollabHub(rawDeps: OrcaPeerCollabHubDeps): OrcaPeerCollabHub {
  const hostInstanceId = randomUUID();
  let syncEpoch = 1;
  let liveQueueSeq = 0;
  const resolveAccountScopeId = (): string => {
    const raw = rawDeps.getAccountScopeId ? rawDeps.getAccountScopeId() : getCurrentDbClientSnapshot()?.userId ?? '';
    return typeof raw === 'string' ? raw : '';
  };
  const emitBoardChanged = (
    event: Omit<OrcaBoardChangeEvent, 'hostInstanceId' | 'syncEpoch' | 'emittedAt'>,
  ): void => {
    if (!rawDeps.onBoardChanged) return;
    try {
      rawDeps.onBoardChanged({
        ...event,
        hostInstanceId,
        syncEpoch,
        emittedAt: (rawDeps.now ?? Date.now)(),
      });
    } catch {
    }
  };
  const emitMessageRecordsChanged = (
    records: readonly OrcaTeamMessageRecord[],
    txSource?: unknown,
  ): void => {
    if (!rawDeps.onBoardChanged) return;
    const latestByTeam = new Map<string, { messageId: string | null; latestSeq: number }>();
    for (const rec of records) {
      const prev = latestByTeam.get(rec.teamId);
      if (!prev || rec.changeSeq >= prev.latestSeq) {
        latestByTeam.set(rec.teamId, { messageId: rec.id, latestSeq: rec.changeSeq });
      }
    }
    const txMaxByTeam = readOrcaTxMaxChangeSeqByTeam(txSource);
    if (txMaxByTeam) {
      for (const [teamId, maxSeq] of Object.entries(txMaxByTeam)) {
        if (typeof maxSeq !== 'number' || !Number.isFinite(maxSeq) || maxSeq <= 0) continue;
        const prev = latestByTeam.get(teamId);
        if (!prev) {
          latestByTeam.set(teamId, { messageId: null, latestSeq: maxSeq });
        } else if (maxSeq > prev.latestSeq) {
          latestByTeam.set(teamId, { messageId: prev.messageId, latestSeq: maxSeq });
        }
      }
    }
    for (const [teamId, entry] of latestByTeam) {
      emitBoardChanged({
        kind: 'message_changed',
        teamId,
        ...(entry.messageId ? { messageId: entry.messageId } : {}),
        latestSeq: entry.latestSeq,
      });
    }
  };
  const observedStore: OrcaPeerCollabStore = {
    get listLinks() { return rawDeps.store.listLinks; },
    get getLink() { return rawDeps.store.getLink; },
    get listPendingVoidNotices() { return rawDeps.store.listPendingVoidNotices; },
    get listPendingRemovedNotices() { return rawDeps.store.listPendingRemovedNotices; },
    get listMessages() { return rawDeps.store.listMessages; },
    get markPeerUserMessageConfirmed() { return rawDeps.store.markPeerUserMessageConfirmed; },
    get hasConfirmedUserHandoff() { return rawDeps.store.hasConfirmedUserHandoff; },
    get getMessageById() { return rawDeps.store.getMessageById; },
    get getLeadReportByReportId() { return rawDeps.store.getLeadReportByReportId; },
    get listTeamPeerGraph() { return rawDeps.store.listTeamPeerGraph; },
    get getMessagesByIds() { return rawDeps.store.getMessagesByIds; },
    get listActivePeerCollabTeams() { return rawDeps.store.listActivePeerCollabTeams; },
    get listTeamsPendingDisableEpoch() { return rawDeps.store.listTeamsPendingDisableEpoch; },
    get advanceTeamDisableEpoch() { return rawDeps.store.advanceTeamDisableEpoch; },
    get getBoardSnapshotPage() { return rawDeps.store.getBoardSnapshotPage; },
    get listBoardDelta() { return rawDeps.store.listBoardDelta; },
    get listDirectPeerCorrections() { return rawDeps.store.listDirectPeerCorrections; },
    get recordLeadAssignmentSettlement() { return rawDeps.store.recordLeadAssignmentSettlement; },
    get getLeadAssignmentSettlements() { return rawDeps.store.getLeadAssignmentSettlements; },
    get getLeadAssignmentReportCoverage() { return rawDeps.store.getLeadAssignmentReportCoverage; },
    setLinksBatch: async (params) => {
      const res = await rawDeps.store.setLinksBatch(params);
      if (res.ok) {
        const txMaxSeq = readOrcaTxMaxChangeSeqByTeam(res)?.[params.teamId];
        emitBoardChanged({
          kind: 'links_changed',
          teamId: params.teamId,
          ...(typeof txMaxSeq === 'number' && Number.isFinite(txMaxSeq) && txMaxSeq > 0
            ? { latestSeq: txMaxSeq }
            : {}),
        });
        const mutatedMessages = [
          ...(res.voidedMessages ?? []),
          ...(res.reconciledRemovedMessages ?? []),
        ];
        if (mutatedMessages.length > 0 || res.hasMessageChanges) {
          emitMessageRecordsChanged(mutatedMessages, res);
        }
      }
      return res;
    },
    reservePeerMessage: async (params) => {
      const res = await rawDeps.store.reservePeerMessage(params);
      if (res.ok && !res.deduplicated && res.message) {
        emitMessageRecordsChanged([res.message], res);
      } else {
        emitMessageRecordsChanged([], res);
      }
      return res;
    },
    recordLeadReportAdoption: async (params) => {
      const res = await rawDeps.store.recordLeadReportAdoption(params);
      if (res.ok && !res.deduplicated && res.message) {
        emitMessageRecordsChanged([res.message], res);
      } else {
        emitMessageRecordsChanged([], res);
      }
      return res;
    },
    finalizeDelivery: async (params) => {
      const res = await rawDeps.store.finalizeDelivery(params);
      if (res.ok && res.updated && res.message) {
        emitMessageRecordsChanged([res.message], res);
      } else {
        emitMessageRecordsChanged(res.ok && res.message ? [res.message] : [], res);
      }
      return res;
    },
    claimForDequeue: async (params) => {
      const res = await rawDeps.store.claimForDequeue(params);
      if (res.ok && res.message) {
        emitMessageRecordsChanged([res.message], res);
      } else if (!res.ok && res.record && (res.errorCode === 'LINK_EPOCH_MISMATCH' || res.errorCode === 'ALREADY_DELIVERED' || res.errorCode === 'TEAM_NOT_ACTIVE' || res.errorCode === 'MEMBER_ARCHIVED')) {
        emitMessageRecordsChanged([res.record], res);
      } else {
        emitMessageRecordsChanged([], res);
      }
      return res;
    },
    inspectPeerQueueItems: async (params) => {
      const items = await rawDeps.store.inspectPeerQueueItems(params);
      if (params.voidStale) {
        const mutated = items
          .filter((item) => (item.state === 'voided' || item.state === 'settled') && item.message)
          .map((item) => item.message!);
        emitMessageRecordsChanged(mutated, items);
      }
      return items;
    },
    editMessage: async (params) => {
      const res = await rawDeps.store.editMessage(params);
      if (res.ok && res.message) emitMessageRecordsChanged([res.message], res);
      return res;
    },
    cancelMessage: async (params) => {
      const res = await rawDeps.store.cancelMessage(params);
      if (res.ok && res.message) emitMessageRecordsChanged([res.message], res);
      return res;
    },
    mergeMessages: async (params) => {
      const res = await rawDeps.store.mergeMessages(params);
      if (res.ok && res.survivor) {
        emitMessageRecordsChanged([res.survivor, ...(res.absorbed ?? [])], res);
      } else {
        emitMessageRecordsChanged([], res);
      }
      return res;
    },
    markVoidNotified: async (params) => {
      const res = await rawDeps.store.markVoidNotified(params);
      emitMessageRecordsChanged(res.claimedMessages, res);
      return res;
    },
    markRemovedNotified: async (params) => {
      const res = await rawDeps.store.markRemovedNotified(params);
      emitMessageRecordsChanged(res.claimedMessages, res);
      return res;
    },
    voidPendingForMember: async (params) => {
      const voided = await rawDeps.store.voidPendingForMember(params);
      const txMaxSeq = readOrcaTxMaxChangeSeqByTeam(voided)?.[params.teamId];
      emitBoardChanged({
        kind: 'links_changed',
        teamId: params.teamId,
        ...(typeof txMaxSeq === 'number' && Number.isFinite(txMaxSeq) && txMaxSeq > 0
          ? { latestSeq: txMaxSeq }
          : {}),
      });
      emitMessageRecordsChanged(voided, voided);
      return voided;
    },
    voidIfLinkStale: async (params) => {
      const voided = await rawDeps.store.voidIfLinkStale(params);
      if (voided) emitMessageRecordsChanged([voided], voided);
      return voided;
    },
    recordReviewNoticeReceipt: async (params) => {
      const res = await rawDeps.store.recordReviewNoticeReceipt(params);
      if (res.ok && res.updated && res.message) emitMessageRecordsChanged([res.message], res);
      return res;
    },
    reconcileConfirmedPendingPeerMessages: async (params) => {
      const promoted = await rawDeps.store.reconcileConfirmedPendingPeerMessages(params);
      emitMessageRecordsChanged(promoted, promoted);
      return promoted;
    },
    reconcileTombstonedPeerMessages: async (params) => {
      const res = await rawDeps.store.reconcileTombstonedPeerMessages(params);
      if (res.ok) emitMessageRecordsChanged(res.messages, res);
      return res;
    },
    reconcilePendingPeerMessage: async (params) => {
      const res = await rawDeps.store.reconcilePendingPeerMessage(params);
      if (
        res.ok
        && res.message
        && res.pendingResolution !== 'already_settled'
        && res.pendingResolution !== 'resume_dispatch'
      ) {
        emitMessageRecordsChanged([res.message], res);
      } else {
        emitMessageRecordsChanged([], res);
      }
      return res;
    },
    voidPendingForTeam: async (params) => {
      const voided = await rawDeps.store.voidPendingForTeam(params);
      emitMessageRecordsChanged(voided, voided);
      return voided;
    },
    reclaimUnconsumedSteer: async (params) => {
      const res = await rawDeps.store.reclaimUnconsumedSteer(params);
      if (res.ok && res.updated && res.message) emitMessageRecordsChanged([res.message], res);
      return res;
    },
  };
  const deps: OrcaPeerCollabHubDeps = {
    ...rawDeps,
    store: observedStore,
  };
  const checkEnabled = (): boolean => {
    try {
      return (deps.isEnabled ?? isOrcaPeerCollabEnabled)();
    } catch {
      return false;
    }
  };
  const checkEnvMode = (): 'on' | 'off' | 'unset' => {
    try {
      return (deps.getEnvMode ?? resolveOrcaPeerCollabEnvMode)();
    } catch {
      return 'unset';
    }
  };
  const readDisableEpochState = (): OrcaPeerCollabDisableEpochState => {
    if (deps.getDisableEpochState) {
      try {
        return deps.getDisableEpochState();
      } catch {
        return {
          ok: false,
          readStatus: 'unreadable',
          envMode: checkEnvMode(),
          effectiveEnabled: false,
          userDisabled: false,
          disableEpoch: 0,
        };
      }
    }
    const envMode = checkEnvMode();
    if (envMode !== 'on') {
      return {
        ok: true,
        readStatus: 'missing',
        envMode,
        effectiveEnabled: false,
        userDisabled: false,
        disableEpoch: 0,
      };
    }
    try {
      const effectiveEnabled = (deps.isEnabled ?? isOrcaPeerCollabEnabled)();
      const rawEpoch = deps.getDisableEpoch ? deps.getDisableEpoch() : 0;
      const disableEpoch = Number.isInteger(rawEpoch) && rawEpoch >= 0 ? rawEpoch : 0;
      return {
        ok: true,
        readStatus: 'ok',
        envMode,
        effectiveEnabled,
        userDisabled: !effectiveEnabled,
        disableEpoch,
      };
    } catch {
      return {
        ok: false,
        readStatus: 'unreadable',
        envMode,
        effectiveEnabled: false,
        userDisabled: false,
        disableEpoch: 0,
      };
    }
  };
  let toggleChain: Promise<unknown> = Promise.resolve();
  let activeDisableReconcile: Promise<{ reconciledTeams: string[]; voidedMessageIds: string[] }> | null = null;
  const now = (): number => (deps.now ?? Date.now)();
  const pendingDeliveryConfirmations = new Map<
    string,
    { messageId: string; mergedMessageIds?: string[]; confirmedAt: number; attempts: number }
  >();
  const pendingReviewReceiptConfirms = new Map<
    string,
    {
      sessionId: string;
      clientId: string;
      reportMessageId: string;
      correctionId: string;
      recipient: OrcaReviewNoticeRecipientRole;
      confirmedAt: number;
      attempts: number;
    }
  >();
  const pendingUserMessageConfirmations = new Map<
    string,
    { sessionId: string; clientId: string; actualClientId?: string; attempts: number }
  >();
  const pendingReviewReceiptDiscards = new Map<
    string,
    {
      sessionId: string;
      clientId: string;
      reportMessageId: string;
      correctionId: string;
      recipient: OrcaReviewNoticeRecipientRole;
      errorCode: string;
      discardedAt: number;
      attempts: number;
    }
  >();
  const pendingPeerDiscardReconciles = new Map<
    string,
    {
      sessionId: string;
      messageId: string;
      discardedAt: number;
      attempts: number;
    }
  >();
  const inFlightPeerDispatches = new Set<string>();
  const inFlightPeerSendPromises = new Map<string, Promise<Awaited<ReturnType<OrcaPeerCollabHub['sendPeerMessage']>>>>();
  const inFlightVoidNoticeIds = new Set<string>();
  const inFlightRemovedNoticeIds = new Set<string>();
  const inFlightCorrectionReviewEmits = new Set<string>();
  const inFlightHostNotices = new Map<string, Promise<HostNoticeDeliveryResult>>();
  const deliveredHostNoticeKeys = new Set<string>();
  const unknownHostNoticeKeys = new Set<string>();
  const notifiedMissingReplyIds = new Set<string>();
  const pendingReviewEmitTeams = new Map<string, number>();
  const pendingVoidNoticeTeams = new Map<string, number>();
  const pendingRemovedNoticeTeams = new Map<string, number>();
  const cancelledWaitingAssignmentsBySender = new Map<string, Set<string>>();
  const recordedAssignmentSettlements = new Map<string, OrcaLeadAssignmentSettlementState>();
  const recordedAssignmentReportCoverage = new Map<string, OrcaLeadAssignmentReportCoverage>();
  const normalizeCoverage = (
    raw: OrcaLeadAssignmentReportCoverage | undefined,
  ): OrcaLeadAssignmentReportCoverage | undefined => {
    if (!raw) return undefined;
    const delivered = raw.delivered === true;
    const queuedReportIds = normalizeReplyIds(undefined, raw.queuedReportIds);
    if (!delivered && queuedReportIds.length === 0) return undefined;
    return {
      ...(delivered ? { delivered: true } : {}),
      ...(queuedReportIds.length > 0 ? { queuedReportIds } : {}),
    };
  };
  const mergeCoverage = (
    a: OrcaLeadAssignmentReportCoverage | undefined,
    b: OrcaLeadAssignmentReportCoverage | undefined,
  ): OrcaLeadAssignmentReportCoverage | undefined => {
    const left = normalizeCoverage(a);
    const right = normalizeCoverage(b);
    if (!left) return right;
    if (!right) return left;
    const delivered = left.delivered === true || right.delivered === true;
    const queuedReportIds = normalizeReplyIds(undefined, [
      ...(left.queuedReportIds ?? []),
      ...(right.queuedReportIds ?? []),
    ]);
    return {
      ...(delivered ? { delivered: true } : {}),
      ...(queuedReportIds.length > 0 ? { queuedReportIds } : {}),
    };
  };
  const SETTLEMENT_RANK: Record<OrcaLeadAssignmentSettlementState, number> = {
    error_settled: 1,
    reminded: 2,
    delivery_unknown: 3,
    settled: 4,
  };
  const assignmentSettlementKey = (teamId: string, senderSessionId: string, assignmentId: string): string =>
    `${teamId}::${senderSessionId}::${assignmentId}`;
  const mergeSettlementState = (
    a: OrcaLeadAssignmentSettlementState | undefined,
    b: OrcaLeadAssignmentSettlementState | undefined,
  ): OrcaLeadAssignmentSettlementState | undefined => {
    if (!a) return b;
    if (!b) return a;
    return SETTLEMENT_RANK[b] >= SETTLEMENT_RANK[a] ? b : a;
  };
  const nextSettlementState = (
    prev: OrcaLeadAssignmentSettlementState | undefined,
    next: OrcaLeadAssignmentSettlementState | null,
    onlyIfCurrent?: OrcaLeadAssignmentSettlementState,
  ): OrcaLeadAssignmentSettlementState | undefined => {
    if (next === null) {
      if (onlyIfCurrent) return prev === onlyIfCurrent ? undefined : prev;
      return undefined;
    }
    if (next === 'settled') return 'settled';
    if (next === 'delivery_unknown') return prev === 'settled' ? 'settled' : 'delivery_unknown';
    if (next === 'reminded') {
      return prev === 'settled' || prev === 'delivery_unknown' ? prev : 'reminded';
    }
    if (prev === 'settled' || prev === 'delivery_unknown' || prev === 'reminded') return prev;
    return 'error_settled';
  };
  let disposed = false;
  let pendingConvergenceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingConvergenceScheduledAttempt: number | null = null;
  let boundDbClientEpoch: number | null = null;
  const MAX_BACKGROUND_CONVERGENCE_ATTEMPTS = 5;
  const DEFAULT_BACKGROUND_CONVERGENCE_MS = 350;

  type HostNoticeDeliveryResult =
    | {
        ok: true;
        deduplicated: boolean;
        state: 'queued' | 'active' | 'accepted' | 'skipped_inactive';
        skippedInactive?: boolean;
        mode?: 'dispatched' | 'queued' | 'steered';
        queuePosition?: number | null;
        held?: boolean;
      }
    | {
        ok: false;
        state: 'rejected' | 'unknown';
        errorCode: string;
        deliveryUnknown?: boolean;
        writeAbortedBeforeDispatch?: boolean;
        skipReceiptOverwrite?: boolean;
      };

  function clearBackgroundConvergenceTimer(): void {
    if (pendingConvergenceTimer) {
      clearTimeout(pendingConvergenceTimer);
      pendingConvergenceTimer = null;
    }
    pendingConvergenceScheduledAttempt = null;
  }

  function resetTransientState(): void {
    clearBackgroundConvergenceTimer();
    syncEpoch += 1;
    boundDbClientEpoch = null;
    pendingDeliveryConfirmations.clear();
    pendingReviewReceiptConfirms.clear();
    pendingUserMessageConfirmations.clear();
    pendingReviewReceiptDiscards.clear();
    pendingPeerDiscardReconciles.clear();
    pendingReviewEmitTeams.clear();
    pendingVoidNoticeTeams.clear();
    pendingRemovedNoticeTeams.clear();
    cancelledWaitingAssignmentsBySender.clear();
    deliveredHostNoticeKeys.clear();
    unknownHostNoticeKeys.clear();
    notifiedMissingReplyIds.clear();
    recordedAssignmentSettlements.clear();
    recordedAssignmentReportCoverage.clear();
  }

  function dispose(): void {
    disposed = true;
    resetTransientState();
  }

  function canRunBackgroundConvergence(): boolean {
    if (disposed || !checkEnabled() || deps.isActiveContext?.() === false) {
      clearBackgroundConvergenceTimer();
      return false;
    }
    const currentEpoch = getCurrentDbClientSnapshot()?.clientEpoch ?? null;
    if (boundDbClientEpoch !== null && currentEpoch !== boundDbClientEpoch) {
      resetTransientState();
      return false;
    }
    return true;
  }

  function hasRetryableReviewNoticeFailure(receipts: readonly OrcaPendingReviewNoticeResult[]): boolean {
    const isRetryableSide = (side: OrcaReviewNoticeRecipientReceipt): boolean =>
      side.state === 'rejected'
      && side.errorCode !== 'DELIVERY_REMOVED'
      && side.errorCode !== 'HOST_NOTICE_DISPATCH_UNCONFIGURED';
    return receipts.some((item) => isRetryableSide(item.lead) || isRetryableSide(item.reporter));
  }

  function getNextBackgroundConvergenceAttempt(): number | null {
    let minAttempts: number | null = null;
    const consider = (attempts: number): void => {
      if (attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) return;
      if (minAttempts === null || attempts < minAttempts) {
        minAttempts = attempts;
      }
    };
    for (const entry of pendingDeliveryConfirmations.values()) consider(entry.attempts);
    for (const entry of pendingReviewReceiptConfirms.values()) consider(entry.attempts);
    for (const entry of pendingUserMessageConfirmations.values()) consider(entry.attempts);
    for (const entry of pendingReviewReceiptDiscards.values()) consider(entry.attempts);
    for (const entry of pendingPeerDiscardReconciles.values()) consider(entry.attempts);
    for (const attempts of pendingReviewEmitTeams.values()) consider(attempts);
    for (const attempts of pendingVoidNoticeTeams.values()) consider(attempts);
    for (const attempts of pendingRemovedNoticeTeams.values()) consider(attempts);
    return minAttempts;
  }

  function scheduleHostBackgroundConvergence(): void {
    if (disposed || !checkEnabled() || deps.isActiveContext?.() === false) return;
    const nextAttempt = getNextBackgroundConvergenceAttempt();
    if (nextAttempt === null) return;
    if (
      pendingConvergenceTimer
      && pendingConvergenceScheduledAttempt !== null
      && pendingConvergenceScheduledAttempt <= nextAttempt
    ) {
      return;
    }
    const currentEpoch = getCurrentDbClientSnapshot()?.clientEpoch ?? null;
    if (boundDbClientEpoch === null) {
      boundDbClientEpoch = currentEpoch;
    } else if (currentEpoch !== boundDbClientEpoch) {
      resetTransientState();
      return;
    }
    if (pendingConvergenceTimer) {
      clearBackgroundConvergenceTimer();
    }
    const baseMs = Math.max(10, deps.pendingConfirmationRetryMs ?? DEFAULT_BACKGROUND_CONVERGENCE_MS);
    const delayMs = baseMs * Math.pow(2, nextAttempt);
    pendingConvergenceScheduledAttempt = nextAttempt;
    const timer = setTimeout(() => {
      if (pendingConvergenceTimer !== timer) return;
      pendingConvergenceTimer = null;
      pendingConvergenceScheduledAttempt = null;
      if (!canRunBackgroundConvergence()) return;
      void flushPendingDeliveryConfirmations(true).catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    pendingConvergenceTimer = timer;
  }

  async function emitReviewNoticesWithRetry(
    teamId: string,
    opts?: { onlyCorrectionId?: string; onlyReportId?: string },
  ): Promise<{ notifiedKeys: string[]; receipts: OrcaPendingReviewNoticeResult[] }> {
    try {
      const outcome = await emitPendingReviewNoticesForTeam(teamId, opts);
      if (hasRetryableReviewNoticeFailure(outcome.receipts)) {
        pendingReviewEmitTeams.set(teamId, 0);
        scheduleHostBackgroundConvergence();
      }
      return outcome;
    } catch {
      pendingReviewEmitTeams.set(teamId, 0);
      scheduleHostBackgroundConvergence();
      return { notifiedKeys: [], receipts: [] };
    }
  }

  type OutgoingPeerWaitState =
    | 'none'
    | 'closed'
    | 'request_uncertain'
    | 'reply_uncertain'
    | 'answered_accepted'
    | 'reply_queued'
    | 'awaiting_reply';

  function pairKey(a: string, b: string): string {
    return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  }

  function isSessionCurrentlyWorking(sessionId: string, excludingSessionId?: string): boolean {
    if (excludingSessionId && sessionId === excludingSessionId) return false;
    if (deps.isSessionWorking?.(sessionId)) return true;
    const coordinator = deps.getCoordinator();
    return coordinator ? Boolean(coordinator.getProjection(sessionId).turnInProgress) : false;
  }

  const CLOSURE_NOTICE_PREFIXES = ORCA_PEER_CLOSURE_NOTICE_PREFIXES;

  const ALL_WAIT_NOTICE_PREFIXES = ORCA_PEER_HOST_NOTICE_PREFIXES;

  function parseNoticeQuestionIds(clientId: string, prefixes: readonly string[]): string[] {
    for (const prefix of prefixes) {
      if (!clientId.startsWith(prefix)) continue;
      const rest = clientId.slice(prefix.length).split(':')[0] ?? '';
      return rest.split(',').map((part) => part.trim()).filter(Boolean);
    }
    return [];
  }

  function extractDeliveredTurnNoticeQuestionIds(
    entry: { clientId: string; retrySourceClientId?: string },
    prefixes: readonly string[],
  ): { noticeIds: string[]; effectiveClientId: string | null } {
    const directIds = parseNoticeQuestionIds(entry.clientId, prefixes);
    if (directIds.length > 0) {
      return { noticeIds: directIds, effectiveClientId: entry.clientId };
    }
    if (entry.retrySourceClientId) {
      const retryIds = parseNoticeQuestionIds(entry.retrySourceClientId, prefixes);
      if (retryIds.length > 0) {
        return { noticeIds: retryIds, effectiveClientId: entry.retrySourceClientId };
      }
    }
    return { noticeIds: [], effectiveClientId: null };
  }

  function sessionHasPendingQueueWork(sessionId: string): boolean {
    const coordinator = deps.getCoordinator();
    if (!coordinator) return false;
    return coordinator.hasQueuedItemWhere(
      sessionId,
      (item) => !isUncertainIsolatedQueueItem(item),
    );
  }

  function hasQueuedClosureNoticeForQuestion(
    senderSessionId: string,
    questionId: string,
    canonicalId: (id: string) => string,
  ): boolean {
    const coordinator = deps.getCoordinator();
    if (!coordinator) return false;
    const canonQ = canonicalId(questionId);
    return coordinator.hasQueuedItemWhere(senderSessionId, (item) => {
      if (isUncertainIsolatedQueueItem(item)) return false;
      const noticeId = resolveOrcaPeerClosureNoticeClientId(item) ?? item.clientId;
      const covered = parseNoticeQuestionIds(noticeId, CLOSURE_NOTICE_PREFIXES);
      return covered.some((id) => id === questionId || canonicalId(id) === canonQ);
    });
  }

  function hasUncertainClosureNoticeForQuestion(
    senderSessionId: string,
    questionId: string,
    canonicalId: (id: string) => string,
  ): boolean {
    const canonQ = canonicalId(questionId);
    const keyPrefix = `${senderSessionId}::`;
    for (const key of unknownHostNoticeKeys) {
      if (!key.startsWith(keyPrefix)) continue;
      const noticeId = key.slice(keyPrefix.length);
      const covered = parseNoticeQuestionIds(noticeId, CLOSURE_NOTICE_PREFIXES);
      if (covered.some((id) => id === questionId || canonicalId(id) === canonQ)) {
        return true;
      }
    }
    const coordinator = deps.getCoordinator();
    if (!coordinator) return false;
    const pendingQueue = coordinator.getQueueControlSnapshot(senderSessionId).pendingQueue;
    for (const item of pendingQueue) {
      if (!isUncertainIsolatedQueueItem(item)) continue;
      const noticeId = resolveOrcaPeerClosureNoticeClientId(item) ?? item.clientId;
      const covered = parseNoticeQuestionIds(noticeId, CLOSURE_NOTICE_PREFIXES);
      if (covered.some((id) => id === questionId || canonicalId(id) === canonQ)) {
        return true;
      }
    }
    return false;
  }

  function getLiveActiveClientIds(sessionId: string): string[] {
    const coordinator = deps.getCoordinator();
    if (!coordinator) return [];
    const ids = new Set(coordinator.getActiveInputClientIds(sessionId));
    if (isSessionCurrentlyWorking(sessionId)) {
      const liveSnap = coordinator.getActiveTurnDeliveredInputs(sessionId);
      if (liveSnap) {
        for (const entry of liveSnap.inputs) {
          if (entry.clientId) ids.add(entry.clientId);
          if (entry.retrySourceClientId) ids.add(entry.retrySourceClientId);
          for (const alias of entry.mergedClientIds ?? []) {
            if (alias) ids.add(alias);
          }
        }
      }
    }
    return [...ids];
  }

  function hasActiveClosureNoticeForQuestion(
    senderSessionId: string,
    questionId: string,
    canonicalId: (id: string) => string,
  ): boolean {
    const activeIds = getLiveActiveClientIds(senderSessionId);
    if (activeIds.length === 0) return false;
    const canonQ = canonicalId(questionId);
    return activeIds.some((clientId) => {
      const covered = parseNoticeQuestionIds(clientId, CLOSURE_NOTICE_PREFIXES);
      return covered.some((id) => id === questionId || canonicalId(id) === canonQ);
    });
  }

  function findQueuedNoticeEntry(
    coordinator: AgentInputCoordinator | null,
    sessionId: string,
    clientId: string,
  ): { found: boolean; position: number | null; held: boolean; uncertain: boolean } {
    if (!coordinator) return { found: false, position: null, held: false, uncertain: false };
    const pendingQueue = coordinator.getQueueControlSnapshot(sessionId).pendingQueue;
    const idx = pendingQueue.findIndex(
      (item) => item.clientId === clientId || resolveOrcaPeerHostNoticeClientId(item) === clientId,
    );
    if (idx < 0) return { found: false, position: null, held: false, uncertain: false };
    const item = pendingQueue[idx]!;
    return {
      found: true,
      position: idx + 1,
      held: Boolean(item.held),
      uncertain: isUncertainIsolatedQueueItem(item),
    };
  }

  async function inspectReviewNoticeRecipientReceipt(params: {
    recipient: OrcaReviewNoticeRecipientRole;
    targetSessionId: string;
    clientId: string;
    stored?: OrcaReviewNoticeStoredReceipt;
  }): Promise<OrcaReviewNoticeRecipientReceipt> {
    const dedupeKey = `${params.targetSessionId}::${params.clientId}`;
    const coordinator = deps.getCoordinator();
    const targetCtx = await deps.resolveTeamContext(params.targetSessionId).catch(() => null);
    const inactiveWorker = Boolean(
      targetCtx?.role === 'worker' && !isWorkerActiveStatus(targetCtx.workerStatus, targetCtx.archived),
    );
    let receiptBackendState: 'unconfigured' | 'absent' | 'removed' | 'read-error' | null = null;

    if (coordinator) {
      if (!coordinator.isQueueRestored(params.targetSessionId)) {
        if (params.stored?.state === 'accepted') {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'accepted',
            queuePosition: null,
            deduplicated: false,
            errorCode: null,
            updatedAt: params.stored.updatedAt,
          };
        }
        if (params.stored?.state === 'skipped_inactive') {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'skipped_inactive',
            queuePosition: null,
            deduplicated: false,
            errorCode: null,
            updatedAt: params.stored.updatedAt,
          };
        }
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: 'unknown',
          queuePosition: null,
          deduplicated: false,
          errorCode: 'QUEUE_NOT_RESTORED',
          updatedAt: params.stored?.updatedAt ?? null,
        };
      }
      if (coordinator.getActiveInputClientIds(params.targetSessionId).includes(params.clientId)) {
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: 'active',
          queuePosition: null,
          deduplicated: false,
          errorCode: null,
          updatedAt: params.stored?.updatedAt ?? null,
        };
      }
      const queuedInfo = findQueuedNoticeEntry(coordinator, params.targetSessionId, params.clientId);
      if (queuedInfo.found) {
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: queuedInfo.uncertain ? 'unknown' : 'queued',
          queuePosition: queuedInfo.position,
          ...(queuedInfo.held ? { held: true } : {}),
          deduplicated: false,
          errorCode: queuedInfo.uncertain ? 'DELIVERY_UNKNOWN' : null,
          updatedAt: params.stored?.updatedAt ?? null,
        };
      }
      const receipt = await coordinator.checkPeerDeliveryReceipt(params.targetSessionId, params.clientId);
      if (receipt === 'accepted' || receipt === 'merged') {
        if (params.stored?.state === 'accepted') {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'accepted',
            queuePosition: null,
            deduplicated: false,
            errorCode: null,
            updatedAt: params.stored.updatedAt,
          };
        }
        let handoffCheck: { ok: true; confirmed: boolean } | { ok: false };
        try {
          handoffCheck = await deps.store.hasConfirmedUserHandoff({
            sessionId: params.targetSessionId,
            clientId: params.clientId,
          });
        } catch {
          handoffCheck = { ok: false };
        }
        if (!handoffCheck.ok) {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'unknown',
            queuePosition: null,
            deduplicated: false,
            errorCode: 'RECEIPT_UNAVAILABLE',
            updatedAt: params.stored?.updatedAt ?? null,
          };
        }
        if (handoffCheck.confirmed) {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'accepted',
            queuePosition: null,
            deduplicated: false,
            errorCode: null,
            updatedAt: params.stored?.updatedAt ?? null,
          };
        }
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: 'unknown',
          queuePosition: null,
          deduplicated: false,
          errorCode: params.stored?.errorCode ?? 'DELIVERY_UNKNOWN',
          updatedAt: params.stored?.updatedAt ?? null,
        };
      }
      if (receipt === 'uncertain') {
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: 'unknown',
          queuePosition: null,
          deduplicated: false,
          errorCode: 'DELIVERY_UNKNOWN',
          updatedAt: params.stored?.updatedAt ?? null,
        };
      }
      if (receipt === 'removed') {
        if (params.stored?.state === 'accepted') {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'accepted',
            queuePosition: null,
            deduplicated: false,
            errorCode: null,
            updatedAt: params.stored.updatedAt,
          };
        }
        let handoffCheck: { ok: true; confirmed: boolean } | { ok: false };
        try {
          handoffCheck = await deps.store.hasConfirmedUserHandoff({
            sessionId: params.targetSessionId,
            clientId: params.clientId,
          });
        } catch {
          handoffCheck = { ok: false };
        }
        if (!handoffCheck.ok) {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'unknown',
            queuePosition: null,
            deduplicated: false,
            errorCode: 'RECEIPT_UNAVAILABLE',
            updatedAt: params.stored?.updatedAt ?? null,
          };
        }
        if (handoffCheck.confirmed) {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'accepted',
            queuePosition: null,
            deduplicated: false,
            errorCode: null,
            updatedAt: params.stored?.updatedAt ?? null,
          };
        }
        if (params.stored?.state === 'unknown' && params.stored.errorCode !== 'DISPATCH_IN_FLIGHT') {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'unknown',
            queuePosition: null,
            deduplicated: false,
            errorCode: params.stored.errorCode ?? 'DELIVERY_UNKNOWN',
            updatedAt: params.stored.updatedAt,
          };
        }
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: 'rejected',
          queuePosition: null,
          deduplicated: false,
          errorCode: 'DELIVERY_REMOVED',
          updatedAt: params.stored?.updatedAt ?? null,
        };
      }
      if (receipt === 'read-error') {
        if (params.stored?.state === 'accepted') {
          return {
            recipient: params.recipient,
            targetSessionId: params.targetSessionId,
            clientId: params.clientId,
            state: 'accepted',
            queuePosition: null,
            deduplicated: false,
            errorCode: null,
            updatedAt: params.stored.updatedAt,
          };
        }
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: 'unknown',
          queuePosition: null,
          deduplicated: false,
          errorCode: 'RECEIPT_UNAVAILABLE',
          updatedAt: params.stored?.updatedAt ?? null,
        };
      }
      receiptBackendState = receipt;
    }

    if (params.stored) {
      if (params.stored.state === 'accepted' || params.stored.state === 'unknown' || params.stored.state === 'rejected') {
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: params.stored.state,
          queuePosition: null,
          deduplicated: false,
          errorCode: params.stored.errorCode ?? null,
          updatedAt: params.stored.updatedAt,
        };
      }
      if (params.stored.state === 'skipped_inactive') {
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: 'skipped_inactive',
          queuePosition: null,
          deduplicated: false,
          errorCode: null,
          updatedAt: params.stored.updatedAt,
        };
      }
      if (receiptBackendState === null || receiptBackendState === 'unconfigured') {
        return {
          recipient: params.recipient,
          targetSessionId: params.targetSessionId,
          clientId: params.clientId,
          state: params.stored.state,
          queuePosition: null,
          deduplicated: false,
          errorCode: params.stored.errorCode ?? null,
          updatedAt: params.stored.updatedAt,
        };
      }
    }

    if (unknownHostNoticeKeys.has(dedupeKey)) {
      return {
        recipient: params.recipient,
        targetSessionId: params.targetSessionId,
        clientId: params.clientId,
        state: 'unknown',
        queuePosition: null,
        deduplicated: false,
        errorCode: 'DELIVERY_UNKNOWN',
        updatedAt: null,
      };
    }

    if (inactiveWorker) {
      return {
        recipient: params.recipient,
        targetSessionId: params.targetSessionId,
        clientId: params.clientId,
        state: 'skipped_inactive',
        queuePosition: null,
        deduplicated: false,
        errorCode: null,
        updatedAt: null,
      };
    }

    return {
      recipient: params.recipient,
      targetSessionId: params.targetSessionId,
      clientId: params.clientId,
      state: 'not_sent',
      queuePosition: null,
      deduplicated: false,
      errorCode: null,
      updatedAt: null,
    };
  }

  async function deliverHostNoticeOnce(
    params: OrcaPeerHostNoticeParams & {
      storedReceipt?: OrcaReviewNoticeStoredReceipt;
      beforeDispatch?: () => Promise<{ ok: true } | { ok: false; errorCode: string }>;
    },
  ): Promise<HostNoticeDeliveryResult> {
    if (!deps.dispatchHostNotice) {
      return { ok: false, state: 'rejected', errorCode: 'HOST_NOTICE_DISPATCH_UNCONFIGURED' };
    }
    const dedupeKey = `${params.targetSessionId}::${params.clientId}`;
    const existing = inFlightHostNotices.get(dedupeKey);
    if (existing) return existing;

    const run = (async (): Promise<HostNoticeDeliveryResult> => {
      const targetCtx = await deps.resolveTeamContext(params.targetSessionId).catch(() => null);
      if (
        (targetCtx?.teamStatus && targetCtx.teamStatus !== 'active')
        || (targetCtx?.role === 'worker' && !isWorkerActiveStatus(targetCtx.workerStatus, targetCtx.archived))
      ) {
        if (params.storedReceipt?.state === 'accepted') {
          deliveredHostNoticeKeys.add(dedupeKey);
          return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
        }
        return { ok: true, deduplicated: false, skippedInactive: true, state: 'skipped_inactive', queuePosition: null };
      }
      const resolvedTargetRole = params.targetRole ?? targetCtx?.role;
      let resolvedSenderSessionId = params.senderSessionId;
      if (!resolvedSenderSessionId && targetCtx) {
        if (targetCtx.role === 'worker') {
          resolvedSenderSessionId = targetCtx.leadSessionId;
        } else if (targetCtx.role === 'lead') {
          const roster = await deps.resolveTeamById(targetCtx.teamId).catch(() => null);
          resolvedSenderSessionId = roster?.workers.find((w) => isWorkerActiveStatus(w.status, w.archived))?.sessionId;
        }
      }

      if (pendingUserMessageConfirmations.has(dedupeKey)) {
        await flushSingleUserMessageConfirmation(dedupeKey);
        deliveredHostNoticeKeys.add(dedupeKey);
        unknownHostNoticeKeys.delete(dedupeKey);
        return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
      }

      const coordinator = deps.getCoordinator();
      let receiptBackendState: 'unconfigured' | 'absent' | 'removed' | 'read-error' | null = null;
      if (coordinator) {
        try {
          await coordinator.ensureQueueRestored(params.targetSessionId);
        } catch {
          return { ok: false, state: 'rejected', errorCode: 'RESTORE_FAILED', skipReceiptOverwrite: true };
        }
        if (getLiveActiveClientIds(params.targetSessionId).includes(params.clientId)) {
          unknownHostNoticeKeys.delete(dedupeKey);
          return { ok: true, deduplicated: true, state: 'active', mode: 'dispatched', queuePosition: null };
        }
        const queuedInfo = findQueuedNoticeEntry(coordinator, params.targetSessionId, params.clientId);
        if (queuedInfo.found) {
          if (queuedInfo.uncertain) {
            unknownHostNoticeKeys.add(dedupeKey);
            return { ok: false, state: 'unknown', errorCode: 'DELIVERY_UNKNOWN', deliveryUnknown: true };
          }
          unknownHostNoticeKeys.delete(dedupeKey);
          return {
            ok: true,
            deduplicated: true,
            state: 'queued',
            mode: 'queued',
            queuePosition: queuedInfo.position,
            ...(queuedInfo.held ? { held: true } : {}),
          };
        }
        const receipt = await coordinator.checkPeerDeliveryReceipt(params.targetSessionId, params.clientId);
        if (receipt === 'accepted' || receipt === 'merged') {
          if (params.storedReceipt?.state === 'accepted') {
            deliveredHostNoticeKeys.add(dedupeKey);
            unknownHostNoticeKeys.delete(dedupeKey);
            return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
          }
          let handoffCheck: { ok: true; confirmed: boolean } | { ok: false };
          try {
            handoffCheck = await deps.store.hasConfirmedUserHandoff({
              sessionId: params.targetSessionId,
              clientId: params.clientId,
            });
          } catch {
            handoffCheck = { ok: false };
          }
          if (!handoffCheck.ok) {
            return { ok: false, state: 'rejected', errorCode: 'RECEIPT_UNAVAILABLE', skipReceiptOverwrite: true };
          }
          if (handoffCheck.confirmed) {
            deliveredHostNoticeKeys.add(dedupeKey);
            unknownHostNoticeKeys.delete(dedupeKey);
            return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
          }
          unknownHostNoticeKeys.add(dedupeKey);
          return {
            ok: false,
            state: 'unknown',
            errorCode: params.storedReceipt?.errorCode ?? 'DELIVERY_UNKNOWN',
            deliveryUnknown: true,
          };
        }
        if (receipt === 'uncertain') {
          unknownHostNoticeKeys.add(dedupeKey);
          return { ok: false, state: 'unknown', errorCode: 'DELIVERY_UNKNOWN', deliveryUnknown: true };
        }
        if (receipt === 'removed') {
          deliveredHostNoticeKeys.delete(dedupeKey);
          if (params.storedReceipt?.state === 'accepted') {
            deliveredHostNoticeKeys.add(dedupeKey);
            unknownHostNoticeKeys.delete(dedupeKey);
            return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
          }
          let handoffCheck: { ok: true; confirmed: boolean } | { ok: false };
          try {
            handoffCheck = await deps.store.hasConfirmedUserHandoff({
              sessionId: params.targetSessionId,
              clientId: params.clientId,
            });
          } catch {
            handoffCheck = { ok: false };
          }
          if (!handoffCheck.ok) {
            return { ok: false, state: 'rejected', errorCode: 'RECEIPT_UNAVAILABLE', skipReceiptOverwrite: true };
          }
          if (handoffCheck.confirmed) {
            deliveredHostNoticeKeys.add(dedupeKey);
            unknownHostNoticeKeys.delete(dedupeKey);
            return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
          }
          if (params.storedReceipt?.state === 'unknown' && params.storedReceipt.errorCode !== 'DISPATCH_IN_FLIGHT') {
            unknownHostNoticeKeys.add(dedupeKey);
            return {
              ok: false,
              state: 'unknown',
              errorCode: params.storedReceipt.errorCode ?? 'DELIVERY_UNKNOWN',
              deliveryUnknown: true,
            };
          }
          unknownHostNoticeKeys.delete(dedupeKey);
          return { ok: false, state: 'rejected', errorCode: 'DELIVERY_REMOVED' };
        }
        if (receipt === 'read-error') {
          if (params.storedReceipt?.state === 'accepted') {
            return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
          }
          return { ok: false, state: 'rejected', errorCode: 'RECEIPT_UNAVAILABLE', skipReceiptOverwrite: true };
        }
        receiptBackendState = receipt;
      }

      if (params.storedReceipt?.state === 'unknown' || unknownHostNoticeKeys.has(dedupeKey)) {
        unknownHostNoticeKeys.add(dedupeKey);
        return {
          ok: false,
          state: 'unknown',
          errorCode: params.storedReceipt?.errorCode ?? 'DELIVERY_UNKNOWN',
          deliveryUnknown: true,
        };
      }

      if (params.storedReceipt?.state === 'accepted') {
        deliveredHostNoticeKeys.add(dedupeKey);
        return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
      }

      if (params.storedReceipt?.state === 'rejected' && params.storedReceipt.errorCode === 'DELIVERY_REMOVED') {
        deliveredHostNoticeKeys.delete(dedupeKey);
        unknownHostNoticeKeys.delete(dedupeKey);
        return { ok: false, state: 'rejected', errorCode: 'DELIVERY_REMOVED' };
      }

      if ((!coordinator || receiptBackendState === 'unconfigured') && deliveredHostNoticeKeys.has(dedupeKey)) {
        return { ok: true, deduplicated: true, state: 'accepted', mode: 'dispatched', queuePosition: null };
      }

      if (params.beforeDispatch) {
        const pre = await params.beforeDispatch();
        if (!pre.ok) {
          return {
            ok: false,
            state: 'rejected',
            errorCode: pre.errorCode,
            writeAbortedBeforeDispatch: true,
          };
        }
      }

      let res: DispatchOrcaInterAgentMessageResult;
      let settledRes: DispatchOrcaInterAgentMessageResult | undefined;
      let dispatchThrew = false;
      try {
        const {
          storedReceipt: _ignoredStoredReceipt,
          beforeDispatch: _ignoredBeforeDispatch,
          ...dispatchParams
        } = params;
        res = await deps.dispatchHostNotice!({
          ...dispatchParams,
          ...(resolvedTargetRole ? { targetRole: resolvedTargetRole } : {}),
          ...(resolvedSenderSessionId ? { senderSessionId: resolvedSenderSessionId } : {}),
        });
        settledRes = res;
      } catch {
        dispatchThrew = true;
        unknownHostNoticeKeys.add(dedupeKey);
        return { ok: false, state: 'unknown', errorCode: 'DELIVERY_UNKNOWN', deliveryUnknown: true };
      } finally {
        if (dispatchThrew || !settledRes?.ok || settledRes.mode === 'dispatched') {
          await notifyQueueSessionChanged(params.targetSessionId).catch(() => undefined);
        }
      }

      if (res.ok) {
        if (res.mode === 'queued') {
          try {
            await deps.awaitQueuePersistence?.(params.targetSessionId);
          } catch {
            return { ok: false, state: 'rejected', errorCode: 'PERSIST_FAILED' };
          }
          const queuedInfo = findQueuedNoticeEntry(coordinator, params.targetSessionId, params.clientId);
          unknownHostNoticeKeys.delete(dedupeKey);
          return {
            ok: true,
            deduplicated: false,
            state: 'queued',
            mode: 'queued',
            queuePosition: queuedInfo.position,
            ...(queuedInfo.held ? { held: true } : {}),
          };
        }
        await enqueueUserMessageConfirmation({
          sessionId: params.targetSessionId,
          clientId: params.clientId,
        });
        deliveredHostNoticeKeys.add(dedupeKey);
        unknownHostNoticeKeys.delete(dedupeKey);
        return { ok: true, deduplicated: false, state: 'accepted', mode: res.mode, queuePosition: null };
      }

      const outcomeCode =
        'code' in res.dispatchOutcome
          ? res.dispatchOutcome.code
          : res.dispatchOutcome.reason;
      if (outcomeCode === 'DELIVERY_UNKNOWN' || res.steerFallbackReason === 'STEER_UNCERTAIN') {
        unknownHostNoticeKeys.add(dedupeKey);
        return { ok: false, state: 'unknown', errorCode: 'DELIVERY_UNKNOWN', deliveryUnknown: true };
      }
      return { ok: false, state: 'rejected', errorCode: outcomeCode };
    })();

    inFlightHostNotices.set(dedupeKey, run);
    try {
      return await run;
    } finally {
      if (inFlightHostNotices.get(dedupeKey) === run) {
        inFlightHostNotices.delete(dedupeKey);
      }
    }
  }

  function analyzeTeamPeerGraph(
    links: readonly OrcaTeamLinkRecord[],
    messages: readonly OrcaTeamMessageRecord[],
    closedByNoticeQuestionIds?: readonly string[],
    uncertainByNoticeQuestionIds?: readonly string[],
  ) {
    const activeLinkEpochByPair = new Map<string, number>();
    for (const link of links) {
      if (link.status === 'active') {
        activeLinkEpochByPair.set(pairKey(link.memberASessionId, link.memberBSessionId), link.linkEpoch);
      }
    }
    const messagesById = new Map<string, OrcaTeamMessageRecord>();
    const indexById = new Map<string, number>();
    const reportBySenderRequest = new Map<string, OrcaTeamMessageRecord>();
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      messagesById.set(msg.id, msg);
      indexById.set(msg.id, i);
      if (msg.channelKind === 'lead_report') {
        reportBySenderRequest.set(`${msg.senderSessionId}\u0000${msg.requestId}`, msg);
      }
    }

    const canonicalId = (id: string): string => {
      let cur = id;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const rec = messagesById.get(cur);
        if (!rec?.mergedIntoMessageId) break;
        cur = rec.mergedIntoMessageId;
      }
      return cur;
    };

    const closedByNoticeSet = new Set<string>();
    for (const qId of closedByNoticeQuestionIds ?? []) {
      closedByNoticeSet.add(qId);
      closedByNoticeSet.add(canonicalId(qId));
    }
    const uncertainByNoticeSet = new Set<string>();
    for (const qId of uncertainByNoticeQuestionIds ?? []) {
      uncertainByNoticeSet.add(qId);
      uncertainByNoticeSet.add(canonicalId(qId));
    }

    const repliesByQuestionId = new Map<string, OrcaTeamMessageRecord[]>();
    for (const msg of messages) {
      if (msg.channelKind !== 'peer' || msg.replyToMessageIds.length === 0) continue;
      for (const rawTargetId of msg.replyToMessageIds) {
        const canon = canonicalId(rawTargetId);
        const list = repliesByQuestionId.get(canon) ?? [];
        if (!list.includes(msg)) {
          list.push(msg);
          repliesByQuestionId.set(canon, list);
        }
      }
    }

    const classifyOutgoingWait = (
      q: OrcaTeamMessageRecord,
      deliveredReplyIds?: ReadonlySet<string>,
      deliveredNoticeIds?: ReadonlySet<string>,
      evaluatingSessionId?: string,
      justClosedWithoutWakeIds?: ReadonlySet<string>,
    ): OutgoingPeerWaitState => {
      if (q.channelKind !== 'peer' || !q.expectsReply) return 'none';
      if (
        q.deliveryStatus === 'voided_disconnected'
        || (q.deliveryStatus === 'rejected' && q.errorCode === 'DELIVERY_REMOVED')
      ) {
        const canonQ = canonicalId(q.id);
        const isEvaluatingSender = evaluatingSessionId !== undefined && evaluatingSessionId === q.senderSessionId;
        const inCurrentTurnNotice = Boolean(
          deliveredNoticeIds && (deliveredNoticeIds.has(q.id) || deliveredNoticeIds.has(canonQ)),
        );
        if (inCurrentTurnNotice) return 'closed';
        const activeNoticeInSenderTurn = hasActiveClosureNoticeForQuestion(q.senderSessionId, q.id, canonicalId);
        if (isEvaluatingSender && activeNoticeInSenderTurn) {
          return 'reply_queued';
        }
        if (closedByNoticeSet.has(q.id) || closedByNoticeSet.has(canonQ) || activeNoticeInSenderTurn) {
          return 'closed';
        }
        if (hasQueuedClosureNoticeForQuestion(q.senderSessionId, q.id, canonicalId)) {
          return 'reply_queued';
        }
        if (
          isEvaluatingSender
          && Boolean(deps.dispatchHostNotice)
          && q.voidNotifiedAt === null
          && !justClosedWithoutWakeIds?.has(q.id)
        ) {
          return 'reply_queued';
        }
        return 'closed';
      }
      if (
        q.deliveryStatus === 'cancelled'
        || q.deliveryStatus === 'rejected'
        || q.deliveryStatus === 'merged'
      ) {
        return 'closed';
      }
      if (q.deliveryStatus === 'uncertain') return 'request_uncertain';
      const canonQ = canonicalId(q.id);
      const isEvaluatingSender = evaluatingSessionId !== undefined && evaluatingSessionId === q.senderSessionId;
      const inCurrentTurnNotice = Boolean(
        deliveredNoticeIds && (deliveredNoticeIds.has(q.id) || deliveredNoticeIds.has(canonQ)),
      );
      const activeNoticeInSenderTurn = hasActiveClosureNoticeForQuestion(q.senderSessionId, q.id, canonicalId);
      if (isEvaluatingSender && activeNoticeInSenderTurn && !inCurrentTurnNotice) {
        return 'reply_queued';
      }
      if (
        closedByNoticeSet.has(q.id)
        || closedByNoticeSet.has(canonQ)
        || inCurrentTurnNotice
        || activeNoticeInSenderTurn
      ) {
        return 'answered_accepted';
      }
      const replies = (repliesByQuestionId.get(canonQ) ?? []).filter(
        (r) => r.senderSessionId === q.recipientSessionId && r.recipientSessionId === q.senderSessionId,
      );
      if (isEvaluatingSender) {
        const activeInputs = getLiveActiveClientIds(q.senderSessionId);
        if (activeInputs.length > 0) {
          const activeSet = new Set(activeInputs);
          if (
            replies.some(
              (r) =>
                (activeSet.has(r.id) || activeSet.has(canonicalId(r.id)))
                && !(deliveredReplyIds && (deliveredReplyIds.has(r.id) || deliveredReplyIds.has(canonicalId(r.id)))),
            )
          ) {
            return 'reply_queued';
          }
        }
      }
      if (
        replies.some(
          (r) =>
            r.deliveryStatus === 'accepted'
            || r.deliveryStatus === 'delivered'
            || Boolean(deliveredReplyIds && (deliveredReplyIds.has(r.id) || deliveredReplyIds.has(canonicalId(r.id)))),
        )
      ) {
        return 'answered_accepted';
      }
      if (replies.some((r) => r.deliveryStatus === 'queued')) {
        return 'reply_queued';
      }
      if (hasQueuedClosureNoticeForQuestion(q.senderSessionId, q.id, canonicalId)) {
        return 'reply_queued';
      }
      if (
        replies.some((r) => r.deliveryStatus === 'uncertain')
        || uncertainByNoticeSet.has(q.id)
        || uncertainByNoticeSet.has(canonQ)
        || hasUncertainClosureNoticeForQuestion(q.senderSessionId, q.id, canonicalId)
      ) {
        return 'reply_uncertain';
      }
      return 'awaiting_reply';
    };

    const correctionAncestors = (msg: OrcaTeamMessageRecord): Set<string> => {
      const ancestors = new Set<string>();
      let cur: OrcaTeamMessageRecord | undefined = msg;
      const visited = new Set<string>();
      while (cur?.correctsMessageId && !visited.has(cur.correctsMessageId)) {
        const targetId = cur.correctsMessageId;
        visited.add(targetId);
        ancestors.add(targetId);
        ancestors.add(canonicalId(targetId));
        cur = messagesById.get(targetId);
      }
      return ancestors;
    };

    const reportRevisionAncestors = (report: OrcaTeamMessageRecord): Set<string> => {
      const ancestors = new Set<string>();
      let cur: OrcaTeamMessageRecord | undefined = report;
      const visited = new Set<string>([report.id]);
      while (cur?.correctsMessageId) {
        const rawRef: string = cur.correctsMessageId;
        const target: OrcaTeamMessageRecord | undefined =
          messagesById.get(rawRef)
          ?? reportBySenderRequest.get(`${report.senderSessionId}\u0000${rawRef}`);
        if (
          !target
          || target.channelKind !== 'lead_report'
          || target.senderSessionId !== report.senderSessionId
          || visited.has(target.id)
        ) {
          break;
        }
        visited.add(target.id);
        ancestors.add(target.id);
        cur = target;
      }
      return ancestors;
    };

    const computePendingReportReviews = (reportIdFilter?: string): OrcaPeerPendingReportReview[] => {
      const leadReports = messages.filter((msg) => msg.channelKind === 'lead_report');
      const validCorrections = messages.filter(
        (msg) =>
          msg.channelKind === 'peer'
          && msg.messageKind === 'correction'
          && Boolean(msg.correctsMessageId)
          && (
            msg.deliveryStatus === 'queued'
            || msg.deliveryStatus === 'accepted'
            || msg.deliveryStatus === 'delivered'
            || (msg.deliveryStatus === 'rejected' && msg.errorCode === 'DELIVERY_REMOVED')
          ),
      );
      const results: OrcaPeerPendingReportReview[] = [];
      for (const report of leadReports) {
        if (reportIdFilter && report.requestId !== reportIdFilter && report.id !== reportIdFilter) {
          continue;
        }
        if (report.adoptedMessageIds.length === 0) continue;
        const adoptedSet = new Set<string>();
        for (const id of report.adoptedMessageIds) {
          adoptedSet.add(id);
          adoptedSet.add(canonicalId(id));
        }
        const ownCovered = new Set<string>(adoptedSet);
        for (const id of adoptedSet) {
          const rec = messagesById.get(id);
          if (!rec) continue;
          for (const anc of correctionAncestors(rec)) {
            ownCovered.add(anc);
          }
        }
        const supersedingReports = leadReports.filter(
          (candidate) =>
            candidate.id !== report.id
            && candidate.senderSessionId === report.senderSessionId
            && reportRevisionAncestors(candidate).has(report.id),
        );
        const matchingCorrections: OrcaTeamMessageRecord[] = [];
        let affectedCorrectionCount = 0;
        let lastCoveringRevision: OrcaTeamMessageRecord | null = null;
        let lastCoveringRevisionIdx = -1;
        for (const corr of validCorrections) {
          if (corr.deliveryStatus === 'rejected' && !report.references?.reviewNotices?.[corr.id]) {
            continue;
          }
          if (ownCovered.has(corr.id) || ownCovered.has(canonicalId(corr.id))) {
            continue;
          }
          const ancestors = correctionAncestors(corr);
          const affectedAdoptedIds = new Set<string>();
          for (const anc of ancestors) {
            if (adoptedSet.has(anc)) {
              affectedAdoptedIds.add(anc);
            }
          }
          if (affectedAdoptedIds.size === 0) continue;
          affectedCorrectionCount += 1;
          const corrCanonicalId = canonicalId(corr.id);
          const corrIdx = indexById.get(corr.id) ?? -1;
          const coveringRevision = supersedingReports.find((rev) => {
            if (rev.adoptedMessageIds.length === 0) return false;
            const revAdopted = new Set<string>();
            for (const id of rev.adoptedMessageIds) {
              revAdopted.add(id);
              revAdopted.add(canonicalId(id));
            }
            if (revAdopted.has(corr.id) || revAdopted.has(corrCanonicalId)) {
              return true;
            }
            let revKeepsStaleAffected = false;
            for (const affectedId of affectedAdoptedIds) {
              if (revAdopted.has(affectedId)) {
                revKeepsStaleAffected = true;
                break;
              }
            }
            for (const adoptedId of revAdopted) {
              const adoptedRec = messagesById.get(adoptedId);
              if (!adoptedRec) continue;
              const adoptedAncestors = correctionAncestors(adoptedRec);
              if (adoptedAncestors.has(corr.id) || adoptedAncestors.has(corrCanonicalId)) {
                return true;
              }
              if (
                !revKeepsStaleAffected
                && adoptedRec.channelKind === 'peer'
                && adoptedRec.messageKind === 'correction'
                && adoptedRec.senderSessionId === corr.senderSessionId
              ) {
                const adoptedIdx = indexById.get(adoptedRec.id) ?? -1;
                const adoptedAtOrAfterCorr =
                  adoptedRec.createdAt > corr.createdAt
                  || (adoptedRec.createdAt === corr.createdAt && adoptedIdx > corrIdx);
                if (adoptedAtOrAfterCorr) {
                  for (const affectedId of affectedAdoptedIds) {
                    if (adoptedAncestors.has(affectedId)) {
                      return true;
                    }
                  }
                }
              }
            }
            return false;
          });
          if (!coveringRevision) {
            matchingCorrections.push(corr);
          } else {
            const revIdx = indexById.get(coveringRevision.id) ?? -1;
            if (revIdx >= lastCoveringRevisionIdx) {
              lastCoveringRevisionIdx = revIdx;
              lastCoveringRevision = coveringRevision;
            }
          }
        }
        const latestSuperseding = supersedingReports.at(-1) ?? null;
        const resolvedByReport =
          matchingCorrections.length === 0
            ? (affectedCorrectionCount > 0 ? lastCoveringRevision : latestSuperseding)
            : null;
        results.push({
          report,
          pendingCorrections: matchingCorrections,
          resolvedByReportId: resolvedByReport ? resolvedByReport.id : null,
        });
      }
      return results;
    };

    const buildWaitGraph = (
      roster: OrcaPeerTeamRoster | null,
      excludingWorkingSessionId?: string,
      deliveredReplyIds?: ReadonlySet<string>,
      deliveredNoticeIds?: ReadonlySet<string>,
    ) => {
      const activeWorkerSessions = new Set<string>(
        (roster?.workers ?? [])
          .filter((w) => isWorkerActiveStatus(w.status, w.archived) && !w.isRemote)
          .map((w) => w.sessionId),
      );
      const edgesBySender = new Map<string, OrcaTeamMessageRecord[]>();
      const reverseSendersByRecipient = new Map<string, Set<string>>();
      const activeProgressNodes = new Set<string>();

      for (const sid of activeWorkerSessions) {
        if (isSessionCurrentlyWorking(sid, excludingWorkingSessionId) || sessionHasPendingQueueWork(sid)) {
          activeProgressNodes.add(sid);
        }
      }

      for (const msg of messages) {
        if (msg.channelKind !== 'peer' || !msg.expectsReply) continue;
        if (!activeWorkerSessions.has(msg.senderSessionId) || !activeWorkerSessions.has(msg.recipientSessionId)) {
          continue;
        }
        const activeEpoch = activeLinkEpochByPair.get(pairKey(msg.senderSessionId, msg.recipientSessionId));
        if (activeEpoch === undefined || msg.linkEpoch !== activeEpoch) continue;
        const wait = classifyOutgoingWait(msg, deliveredReplyIds, deliveredNoticeIds);
        if (wait === 'reply_queued') {
          activeProgressNodes.add(msg.senderSessionId);
          continue;
        }
        if (wait !== 'awaiting_reply') continue;
        if (
          msg.deliveryStatus === 'queued'
          || msg.deliveryStatus === 'pending'
          || msg.deliveryStatus === 'accepted'
          || msg.deliveryStatus === 'delivered'
        ) {
          if (msg.deliveryStatus === 'queued' || msg.deliveryStatus === 'pending') {
            activeProgressNodes.add(msg.recipientSessionId);
          }
          const list = edgesBySender.get(msg.senderSessionId) ?? [];
          list.push(msg);
          edgesBySender.set(msg.senderSessionId, list);
          let rev = reverseSendersByRecipient.get(msg.recipientSessionId);
          if (!rev) {
            rev = new Set();
            reverseSendersByRecipient.set(msg.recipientSessionId, rev);
          }
          rev.add(msg.senderSessionId);
        }
      }

      const canReachActive = new Set<string>(activeProgressNodes);
      const queue = [...activeProgressNodes];
      for (let i = 0; i < queue.length; i += 1) {
        const cur = queue[i]!;
        const parents = reverseSendersByRecipient.get(cur);
        if (!parents) continue;
        for (const parent of parents) {
          if (canReachActive.has(parent)) continue;
          canReachActive.add(parent);
          queue.push(parent);
        }
      }

      return { edgesBySender, canReachActive };
    };

    const detectIdleMutualWaitCycles = (
      roster: OrcaPeerTeamRoster | null,
      excludingWorkingSessionId?: string,
      deliveredReplyIds?: ReadonlySet<string>,
      deliveredNoticeIds?: ReadonlySet<string>,
    ): Array<{ members: string[]; questions: OrcaTeamMessageRecord[] }> => {
      const { edgesBySender, canReachActive } = buildWaitGraph(
        roster,
        excludingWorkingSessionId,
        deliveredReplyIds,
        deliveredNoticeIds,
      );

      const adj = new Map<string, string[]>();
      const allNodes = new Set<string>();
      for (const [sender, edges] of edgesBySender.entries()) {
        allNodes.add(sender);
        const nextSet = new Set<string>();
        for (const edge of edges) {
          if (edge.deliveryStatus !== 'accepted' && edge.deliveryStatus !== 'delivered') continue;
          allNodes.add(edge.recipientSessionId);
          nextSet.add(edge.recipientSessionId);
        }
        adj.set(sender, [...nextSet].sort());
      }

      let nextIndex = 0;
      const indices = new Map<string, number>();
      const lowlinks = new Map<string, number>();
      const stack: string[] = [];
      const onStack = new Set<string>();
      const sccs: string[][] = [];

      const strongConnect = (v: string) => {
        indices.set(v, nextIndex);
        lowlinks.set(v, nextIndex);
        nextIndex += 1;
        stack.push(v);
        onStack.add(v);

        for (const w of adj.get(v) ?? []) {
          if (!indices.has(w)) {
            strongConnect(w);
            lowlinks.set(v, Math.min(lowlinks.get(v)!, lowlinks.get(w)!));
          } else if (onStack.has(w)) {
            lowlinks.set(v, Math.min(lowlinks.get(v)!, indices.get(w)!));
          }
        }

        if (lowlinks.get(v) === indices.get(v)) {
          const component: string[] = [];
          for (;;) {
            const w = stack.pop()!;
            onStack.delete(w);
            component.push(w);
            if (w === v) break;
          }
          if (component.length >= 2) {
            sccs.push(component);
          }
        }
      };

      for (const node of [...allNodes].sort()) {
        if (!indices.has(node)) strongConnect(node);
      }

      const cycles: Array<{ members: string[]; questions: OrcaTeamMessageRecord[] }> = [];
      for (const component of sccs) {
        if (component.some((sid) => canReachActive.has(sid))) continue;
        const memberSet = new Set(component);
        const cycleQuestions: OrcaTeamMessageRecord[] = [];
        for (const sid of component) {
          for (const edge of edgesBySender.get(sid) ?? []) {
            if (
              (edge.deliveryStatus === 'accepted' || edge.deliveryStatus === 'delivered')
              && memberSet.has(edge.recipientSessionId)
            ) {
              cycleQuestions.push(edge);
            }
          }
        }
        if (cycleQuestions.length === 0) continue;
        cycles.push({
          members: [...component].sort(),
          questions: cycleQuestions.sort((a, b) => a.id.localeCompare(b.id)),
        });
      }
      return cycles;
    };

    const computeActiveReachableNodes = (
      roster: OrcaPeerTeamRoster | null,
      excludingWorkingSessionId?: string,
      deliveredReplyIds?: ReadonlySet<string>,
      deliveredNoticeIds?: ReadonlySet<string>,
    ): Set<string> => buildWaitGraph(roster, excludingWorkingSessionId, deliveredReplyIds, deliveredNoticeIds).canReachActive;

    return {
      activeLinkEpochByPair,
      messagesById,
      canonicalId,
      repliesByQuestionId,
      classifyOutgoingWait,
      reportRevisionAncestors,
      computePendingReportReviews,
      detectIdleMutualWaitCycles,
      computeActiveReachableNodes,
    };
  }

  async function collectDisconnectQueueEvidence(
    sessionIds: Iterable<string>,
    opts?: { strict?: boolean; isolateSessionErrors?: boolean },
  ): Promise<{
    excludeMessageIds: string[];
    confirmedQueuedMessageIds: string[];
    restoredQueueSessionIds: string[];
    unavailableQueueSessionIds: string[];
  }> {
    const strict = opts?.strict === true;
    const isolateSessionErrors = opts?.isolateSessionErrors === true;
    const uniqueSessions = [...new Set(sessionIds)].filter((sid) => typeof sid === 'string' && sid.length > 0);
    const coordinator = deps.getCoordinator();
    const exclude = new Set<string>([...pendingDeliveryConfirmations.keys(), ...inFlightPeerDispatches]);
    const confirmedQueued = new Set<string>();
    const restoredQueueSessions = new Set<string>();
    const unavailableQueueSessions = new Set<string>();

    for (const sid of uniqueSessions) {
      let sessionFailed = false;
      if (coordinator?.awaitLatestSnapshotPersistence) {
        try {
          await coordinator.awaitLatestSnapshotPersistence(sid);
        } catch (err) {
          if (isolateSessionErrors) {
            sessionFailed = true;
          } else if (strict) {
            throw new Error(
              err instanceof Error && err.message
                ? `Queue snapshot persistence unavailable: ${err.message}`
                : 'Queue snapshot persistence unavailable',
            );
          }
        }
      }
      if (!sessionFailed && deps.awaitQueuePersistence) {
        try {
          await deps.awaitQueuePersistence(sid);
        } catch (err) {
          if (isolateSessionErrors) {
            sessionFailed = true;
          } else if (strict) {
            throw new Error(
              err instanceof Error && err.message
                ? `Queue persistence unavailable: ${err.message}`
                : 'Queue persistence unavailable',
            );
          }
        }
      }
      if (sessionFailed) {
        unavailableQueueSessions.add(sid);
        continue;
      }
      if (coordinator) {
        try {
          const sessionInFlight = [...coordinator.getInFlightPeerDeliveryClientIds(sid)];
          const sessionPlain = coordinator.getPlainQueuedPeerDeliveryClientIds(sid);
          for (const id of sessionInFlight) exclude.add(id);
          if (sessionPlain !== null) {
            restoredQueueSessions.add(sid);
            for (const id of sessionPlain) confirmedQueued.add(id);
          }
        } catch (err) {
          if (isolateSessionErrors) {
            unavailableQueueSessions.add(sid);
            continue;
          }
          if (strict) {
            throw new Error(
              err instanceof Error && err.message
                ? `Queue state unavailable: ${err.message}`
                : 'Queue state unavailable',
            );
          }
        }
      }
    }
    for (const id of exclude) confirmedQueued.delete(id);
    return {
      excludeMessageIds: [...exclude],
      confirmedQueuedMessageIds: [...confirmedQueued],
      restoredQueueSessionIds: [...restoredQueueSessions],
      unavailableQueueSessionIds: [...unavailableQueueSessions],
    };
  }

  async function flushSingleUserMessageConfirmation(confirmKey: string): Promise<boolean> {
    const entry = pendingUserMessageConfirmations.get(confirmKey);
    if (!entry) return true;
    try {
      const confirmed = await deps.store.markPeerUserMessageConfirmed({
        sessionId: entry.sessionId,
        clientId: entry.clientId,
        ...(entry.actualClientId ? { actualClientId: entry.actualClientId } : {}),
      });
      if (confirmed) {
        if (pendingUserMessageConfirmations.get(confirmKey) === entry) {
          pendingUserMessageConfirmations.delete(confirmKey);
        }
        return true;
      }
    } catch {
    }
    return false;
  }

  async function enqueueUserMessageConfirmation(params: {
    sessionId: string;
    clientId: string;
    actualClientId?: string;
  }): Promise<boolean> {
    const confirmKey = `${params.sessionId}::${params.clientId}`;
    const entry = {
      sessionId: params.sessionId,
      clientId: params.clientId,
      ...(params.actualClientId && params.actualClientId !== params.clientId
        ? { actualClientId: params.actualClientId }
        : {}),
      attempts: 0,
    };
    pendingUserMessageConfirmations.set(confirmKey, entry);
    const confirmed = await flushSingleUserMessageConfirmation(confirmKey);
    if (!confirmed && pendingUserMessageConfirmations.get(confirmKey) === entry) {
      scheduleHostBackgroundConvergence();
    }
    return confirmed;
  }

  function collectLivePendingQueueClientIds(sessionIds: Iterable<string>): string[] {
    const coordinator = deps.getCoordinator();
    if (!coordinator) return [];
    const ids = new Set<string>();
    for (const sid of sessionIds) {
      for (const item of coordinator.getQueueControlSnapshot(sid).pendingQueue) {
        ids.add(item.clientId);
        if (isOrcaPeerDeliveryItem(item)) ids.add(peerMessageIdOf(item));
        for (const absorbed of item.mergedDeliveryClientIds ?? []) {
          if (absorbed) ids.add(absorbed);
        }
      }
    }
    return [...ids];
  }

  async function flushPendingDeliveryConfirmations(fromBackgroundTimer = false): Promise<void> {
    if (
      pendingUserMessageConfirmations.size === 0
      && pendingDeliveryConfirmations.size === 0
      && pendingReviewReceiptConfirms.size === 0
      && pendingReviewReceiptDiscards.size === 0
      && pendingPeerDiscardReconciles.size === 0
      && pendingReviewEmitTeams.size === 0
      && pendingVoidNoticeTeams.size === 0
      && pendingRemovedNoticeTeams.size === 0
    ) {
      clearBackgroundConvergenceTimer();
      return;
    }
    if (fromBackgroundTimer && !canRunBackgroundConvergence()) {
      return;
    }
    const userConfirmEntries = [...pendingUserMessageConfirmations.entries()];
    for (const [confirmKey, entry] of userConfirmEntries) {
      if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
      if (fromBackgroundTimer && entry.attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) continue;
      const succeeded = await flushSingleUserMessageConfirmation(confirmKey);
      if (!succeeded && fromBackgroundTimer && pendingUserMessageConfirmations.get(confirmKey) === entry) {
        entry.attempts += 1;
      }
    }
    const entries = [...pendingDeliveryConfirmations.values()];
    const confirmedCorrections: Array<{ teamId: string; id: string }> = [];
    for (const entry of entries) {
      if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
      if (fromBackgroundTimer && entry.attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) continue;
      let succeeded = false;
      try {
        const res = await deps.store.finalizeDelivery({
          id: entry.messageId,
          nextStatus: 'accepted',
          allowFromVoidedOrUncertain: true,
          ...(entry.mergedMessageIds?.length ? { mergedMessageIds: entry.mergedMessageIds } : {}),
          now: entry.confirmedAt,
        });
        if (res.ok) {
          succeeded = true;
          if (pendingDeliveryConfirmations.get(entry.messageId) === entry) {
            pendingDeliveryConfirmations.delete(entry.messageId);
          }
          if (
            res.message
            && res.message.channelKind === 'peer'
            && res.message.messageKind === 'correction'
            && Boolean(res.message.correctsMessageId)
            && (res.message.deliveryStatus === 'accepted' || res.message.deliveryStatus === 'delivered')
          ) {
            confirmedCorrections.push({ teamId: res.message.teamId, id: res.message.id });
          }
        }
      } catch {
      }
      if (!succeeded && fromBackgroundTimer && pendingDeliveryConfirmations.get(entry.messageId) === entry) {
        entry.attempts += 1;
      }
    }
    const reviewConfirmEntries = [...pendingReviewReceiptConfirms.entries()];
    for (const [confirmKey, entry] of reviewConfirmEntries) {
      if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
      if (fromBackgroundTimer && entry.attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) continue;
      let succeeded = false;
      try {
        const targetCtx = await deps.resolveTeamContext(entry.sessionId);
        if (targetCtx?.teamId) {
          const saved = await deps.store.recordReviewNoticeReceipt({
            teamId: targetCtx.teamId,
            reportMessageId: entry.reportMessageId,
            correctionId: entry.correctionId,
            recipient: entry.recipient,
            clientId: entry.clientId,
            targetSessionId: entry.sessionId,
            state: 'accepted',
            errorCode: null,
            allowResolveInFlight: true,
            now: entry.confirmedAt,
          });
          if (saved.ok || saved.errorCode === 'TARGET_SESSION_MISMATCH' || saved.errorCode === 'NOT_FOUND') {
            succeeded = true;
            if (pendingReviewReceiptConfirms.get(confirmKey) === entry) {
              pendingReviewReceiptConfirms.delete(confirmKey);
            }
          }
        }
      } catch {
      }
      if (!succeeded && fromBackgroundTimer && pendingReviewReceiptConfirms.get(confirmKey) === entry) {
        entry.attempts += 1;
      }
    }
    const reviewDiscardEntries = [...pendingReviewReceiptDiscards.entries()];
    for (const [discardKey, entry] of reviewDiscardEntries) {
      if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
      if (fromBackgroundTimer && entry.attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) continue;
      if (pendingReviewReceiptConfirms.has(discardKey)) {
        if (pendingReviewReceiptDiscards.get(discardKey) === entry) {
          pendingReviewReceiptDiscards.delete(discardKey);
        }
        continue;
      }
      let succeeded = false;
      try {
        const handoffCheck = await deps.store.hasConfirmedUserHandoff({
          sessionId: entry.sessionId,
          clientId: entry.clientId,
        });
        if (!handoffCheck.ok) {
          succeeded = false;
        } else if (handoffCheck.confirmed) {
          succeeded = true;
          if (pendingReviewReceiptDiscards.get(discardKey) === entry) {
            pendingReviewReceiptDiscards.delete(discardKey);
          }
        } else {
          const targetCtx = await deps.resolveTeamContext(entry.sessionId);
          if (!targetCtx?.teamId) {
            succeeded = true;
            if (pendingReviewReceiptDiscards.get(discardKey) === entry) {
              pendingReviewReceiptDiscards.delete(discardKey);
            }
          } else {
            deliveredHostNoticeKeys.delete(discardKey);
            unknownHostNoticeKeys.delete(discardKey);
            const saved = await deps.store.recordReviewNoticeReceipt({
              teamId: targetCtx.teamId,
              reportMessageId: entry.reportMessageId,
              correctionId: entry.correctionId,
              recipient: entry.recipient,
              clientId: entry.clientId,
              targetSessionId: entry.sessionId,
              state: 'rejected',
              errorCode: entry.errorCode,
              now: entry.discardedAt,
            });
            if (saved.ok || saved.errorCode === 'TARGET_SESSION_MISMATCH' || saved.errorCode === 'NOT_FOUND') {
              succeeded = true;
              if (pendingReviewReceiptDiscards.get(discardKey) === entry) {
                pendingReviewReceiptDiscards.delete(discardKey);
              }
            }
          }
        }
      } catch {
      }
      if (!succeeded && fromBackgroundTimer && pendingReviewReceiptDiscards.get(discardKey) === entry) {
        entry.attempts += 1;
      }
    }
    const peerDiscardEntries = [...pendingPeerDiscardReconciles.entries()];
    for (const [discardKey, entry] of peerDiscardEntries) {
      if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
      if (fromBackgroundTimer && entry.attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) continue;
      if (pendingDeliveryConfirmations.has(entry.messageId)) {
        if (pendingPeerDiscardReconciles.get(discardKey) === entry) {
          pendingPeerDiscardReconciles.delete(discardKey);
        }
        continue;
      }
      if (inFlightPeerDispatches.has(entry.messageId)) continue;
      let succeeded = false;
      try {
        const targetCtx = await deps.resolveTeamContext(entry.sessionId);
        if (!targetCtx?.teamId) {
          succeeded = true;
          if (pendingPeerDiscardReconciles.get(discardKey) === entry) {
            pendingPeerDiscardReconciles.delete(discardKey);
          }
        } else {
          const evidence = await collectDisconnectQueueEvidence([entry.sessionId], { isolateSessionErrors: true });
          if (!evidence.unavailableQueueSessionIds.includes(entry.sessionId)) {
            const exclude = new Set<string>([
              ...evidence.excludeMessageIds,
              ...collectLivePendingQueueClientIds([entry.sessionId]),
            ]);
            const res = await deps.store.reconcileTombstonedPeerMessages({
              teamId: targetCtx.teamId,
              messageIds: [entry.messageId],
              ...(exclude.size > 0 ? { excludeClientIds: [...exclude] } : {}),
              ...(evidence.confirmedQueuedMessageIds.length > 0
                ? { confirmedQueuedMessageIds: evidence.confirmedQueuedMessageIds }
                : {}),
              restoredQueueSessionIds: evidence.restoredQueueSessionIds,
              now: entry.discardedAt,
            });
            if (res.ok) {
              succeeded = true;
              if (pendingPeerDiscardReconciles.get(discardKey) === entry) {
                pendingPeerDiscardReconciles.delete(discardKey);
              }
              if (res.messages.length > 0 && checkEnabled() && deps.dispatchHostNotice) {
                await emitRemovedNoticesOnce(res.messages).catch(() => undefined);
              }
            }
          }
        }
      } catch {
      }
      if (!succeeded && fromBackgroundTimer && pendingPeerDiscardReconciles.get(discardKey) === entry) {
        entry.attempts += 1;
      }
    }
    if (confirmedCorrections.length > 0 && checkEnabled() && deps.dispatchHostNotice) {
      for (const corr of confirmedCorrections) {
        if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
        if (inFlightCorrectionReviewEmits.has(corr.id)) continue;
        inFlightCorrectionReviewEmits.add(corr.id);
        try {
          await emitReviewNoticesWithRetry(corr.teamId, { onlyCorrectionId: corr.id });
        } finally {
          inFlightCorrectionReviewEmits.delete(corr.id);
        }
      }
    }
    if (pendingReviewEmitTeams.size > 0 && checkEnabled() && deps.dispatchHostNotice) {
      const teamsToRetry = [...pendingReviewEmitTeams.entries()];
      for (const [teamId, attempts] of teamsToRetry) {
        if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
        if (fromBackgroundTimer && attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) {
          pendingReviewEmitTeams.delete(teamId);
          continue;
        }
        let resolved = false;
        try {
          const outcome = await emitPendingReviewNoticesForTeam(teamId);
          if (!hasRetryableReviewNoticeFailure(outcome.receipts)) {
            resolved = true;
            pendingReviewEmitTeams.delete(teamId);
          }
        } catch {
        }
        if (!resolved && fromBackgroundTimer && pendingReviewEmitTeams.get(teamId) === attempts) {
          const nextAttempts = attempts + 1;
          if (nextAttempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) {
            pendingReviewEmitTeams.delete(teamId);
          } else {
            pendingReviewEmitTeams.set(teamId, nextAttempts);
          }
        }
      }
    }
    if (pendingVoidNoticeTeams.size > 0 && checkEnabled() && deps.dispatchHostNotice) {
      const teamsToRetry = [...pendingVoidNoticeTeams.entries()];
      for (const [teamId, attempts] of teamsToRetry) {
        if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
        if (fromBackgroundTimer && attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) {
          pendingVoidNoticeTeams.delete(teamId);
          continue;
        }
        let resolved = false;
        try {
          const outcome = await flushPendingVoidNoticesWithOutcome({ teamId });
          if (!outcome.hadRetryableFailure) {
            resolved = true;
            pendingVoidNoticeTeams.delete(teamId);
          }
        } catch {
        }
        if (!resolved && fromBackgroundTimer && pendingVoidNoticeTeams.get(teamId) === attempts) {
          const nextAttempts = attempts + 1;
          if (nextAttempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) {
            pendingVoidNoticeTeams.delete(teamId);
          } else {
            pendingVoidNoticeTeams.set(teamId, nextAttempts);
          }
        }
      }
    }
    if (pendingRemovedNoticeTeams.size > 0 && checkEnabled() && deps.dispatchHostNotice) {
      const teamsToRetry = [...pendingRemovedNoticeTeams.entries()];
      for (const [teamId, attempts] of teamsToRetry) {
        if (fromBackgroundTimer && !canRunBackgroundConvergence()) return;
        if (fromBackgroundTimer && attempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) {
          pendingRemovedNoticeTeams.delete(teamId);
          continue;
        }
        let resolved = false;
        try {
          const outcome = await flushPendingRemovedNotices({ teamId });
          if (!outcome.hadRetryableFailure) {
            resolved = true;
            pendingRemovedNoticeTeams.delete(teamId);
          }
        } catch {
        }
        if (!resolved && fromBackgroundTimer && pendingRemovedNoticeTeams.get(teamId) === attempts) {
          const nextAttempts = attempts + 1;
          if (nextAttempts >= MAX_BACKGROUND_CONVERGENCE_ATTEMPTS) {
            pendingRemovedNoticeTeams.delete(teamId);
          } else {
            pendingRemovedNoticeTeams.set(teamId, nextAttempts);
          }
        }
      }
    }
    if (getNextBackgroundConvergenceAttempt() === null) {
      clearBackgroundConvergenceTimer();
    } else if (fromBackgroundTimer) {
      scheduleHostBackgroundConvergence();
    }
  }

  async function confirmPeerMessageDelivered(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    mode: 'turn' | 'steer' | 'reconcile';
  }): Promise<void> {
    if (!isOrcaPeerDeliveryItem(params.item)) {
      const reviewClientId = resolveOrcaReviewNoticeClientId(params.item);
      if (reviewClientId) {
        const reviewRef = parseReviewNoticeClientId(reviewClientId);
        if (!reviewRef) return;
        const confirmedAt = now();
        await enqueueUserMessageConfirmation({
          sessionId: params.sessionId,
          clientId: reviewClientId,
          ...(params.item.clientId !== reviewClientId ? { actualClientId: params.item.clientId } : {}),
        });
        const confirmKey = `${params.sessionId}::${reviewClientId}`;
        deliveredHostNoticeKeys.add(confirmKey);
        unknownHostNoticeKeys.delete(confirmKey);
        pendingReviewReceiptDiscards.delete(confirmKey);
        pendingReviewReceiptConfirms.set(confirmKey, {
          sessionId: params.sessionId,
          clientId: reviewClientId,
          reportMessageId: reviewRef.reportMessageId,
          correctionId: reviewRef.correctionId,
          recipient: reviewRef.recipient,
          confirmedAt,
          attempts: 0,
        });
        await flushPendingDeliveryConfirmations();
        if (pendingReviewReceiptConfirms.has(confirmKey) || pendingUserMessageConfirmations.has(confirmKey)) {
          scheduleHostBackgroundConvergence();
        }
        return;
      }
      const hostNoticeClientId = resolveOrcaPeerHostNoticeClientId(params.item);
      if (!hostNoticeClientId) return;
      await enqueueUserMessageConfirmation({
        sessionId: params.sessionId,
        clientId: hostNoticeClientId,
        ...(params.item.clientId !== hostNoticeClientId ? { actualClientId: params.item.clientId } : {}),
      });
      const dedupeKey = `${params.sessionId}::${hostNoticeClientId}`;
      deliveredHostNoticeKeys.add(dedupeKey);
      unknownHostNoticeKeys.delete(dedupeKey);
      return;
    }
    const messageId = peerMessageIdOf(params.item);
    const mergedMessageIds = params.item.mergedDeliveryClientIds?.length
      ? [...params.item.mergedDeliveryClientIds]
      : undefined;
    pendingPeerDiscardReconciles.delete(`${params.sessionId}::${messageId}`);
    for (const absorbedId of mergedMessageIds ?? []) {
      pendingPeerDiscardReconciles.delete(`${params.sessionId}::${absorbedId}`);
    }
    pendingDeliveryConfirmations.set(messageId, {
      messageId,
      ...(mergedMessageIds ? { mergedMessageIds } : {}),
      confirmedAt: now(),
      attempts: 0,
    });
    await flushPendingDeliveryConfirmations();
    if (pendingDeliveryConfirmations.has(messageId)) {
      await deps.store
        .markPeerUserMessageConfirmed({
          sessionId: params.sessionId,
          clientId: messageId,
          ...(params.item.clientId !== messageId ? { actualClientId: params.item.clientId } : {}),
        })
        .catch(() => undefined);
      scheduleHostBackgroundConvergence();
    }
  }

  async function markPeerMessageUncertain(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    errorCode?: string;
    errorMessage?: string;
  }): Promise<void> {
    if (!isOrcaPeerDeliveryItem(params.item)) {
      const reviewClientId = resolveOrcaReviewNoticeClientId(params.item);
      if (reviewClientId) {
        const dedupeKey = `${params.sessionId}::${reviewClientId}`;
        pendingUserMessageConfirmations.delete(dedupeKey);
        deliveredHostNoticeKeys.delete(dedupeKey);
        unknownHostNoticeKeys.add(dedupeKey);
        const reviewRef = parseReviewNoticeClientId(reviewClientId);
        if (!reviewRef) return;
        try {
          const targetCtx = await deps.resolveTeamContext(params.sessionId);
          if (!targetCtx?.teamId) return;
          await deps.store.recordReviewNoticeReceipt({
            teamId: targetCtx.teamId,
            reportMessageId: reviewRef.reportMessageId,
            correctionId: reviewRef.correctionId,
            recipient: reviewRef.recipient,
            clientId: reviewClientId,
            targetSessionId: params.sessionId,
            state: 'unknown',
            errorCode: params.errorCode ?? 'DELIVERY_UNKNOWN',
            allowResolveInFlight: true,
            now: now(),
          });
        } catch {
        }
        return;
      }
      const hostNoticeClientId = resolveOrcaPeerHostNoticeClientId(params.item);
      if (!hostNoticeClientId) return;
      const dedupeKey = `${params.sessionId}::${hostNoticeClientId}`;
      pendingUserMessageConfirmations.delete(dedupeKey);
      deliveredHostNoticeKeys.delete(dedupeKey);
      unknownHostNoticeKeys.add(dedupeKey);
      return;
    }
    const ids = new Set<string>([peerMessageIdOf(params.item)]);
    for (const absorbedId of params.item.mergedDeliveryClientIds ?? []) {
      if (absorbedId) ids.add(absorbedId);
    }
    const ts = now();
    for (const id of ids) {
      try {
        await deps.store.finalizeDelivery({
          id,
          nextStatus: 'uncertain',
          errorCode: params.errorCode ?? 'DELIVERY_UNKNOWN',
          errorMessage: params.errorMessage ?? 'Peer steer outcome unknown',
          now: ts,
        });
      } catch {
      }
    }
  }

  async function reclaimUnconsumedPeerSteer(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
  }): Promise<void> {
    if (!isOrcaPeerDeliveryItem(params.item)) return;
    const messageId = peerMessageIdOf(params.item);
    pendingDeliveryConfirmations.delete(messageId);
    try {
      await deps.store.reclaimUnconsumedSteer({
        messageId,
        now: now(),
      });
    } catch {
    }
  }

  async function reconcileUndispatchedPeerMessage(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
  }): Promise<void> {
    if (!checkEnabled() || !isOrcaPeerDeliveryItem(params.item)) return;
    const candidateIds = new Set<string>([peerMessageIdOf(params.item)]);
    for (const absorbedId of params.item.mergedDeliveryClientIds ?? []) {
      if (absorbedId) candidateIds.add(absorbedId);
    }
    const voidedMessages: OrcaTeamMessageRecord[] = [];
    for (const id of candidateIds) {
      if (pendingDeliveryConfirmations.has(id) || inFlightPeerDispatches.has(id)) continue;
      try {
        const voided = await deps.store.voidIfLinkStale({ messageId: id, now: now() });
        if (voided) voidedMessages.push(voided);
      } catch {
      }
    }
    if (voidedMessages.length > 0) {
      discardFromCoordinator(params.sessionId, params.item.clientId);
      await emitVoidNoticesOnce(voidedMessages);
    }
  }

  async function reconcileDiscardedPeerMessage(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    messageIds?: readonly string[];
  }): Promise<void> {
    if ((!checkEnabled() && checkEnvMode() !== 'on') || !isOrcaPeerDeliveryItem(params.item)) return;
    const rawIds =
      params.messageIds !== undefined
        ? params.messageIds
        : [
            peerMessageIdOf(params.item),
            params.item.clientId,
            ...(params.item.mergedDeliveryClientIds ?? []),
          ];
    const candidateIds = [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
      .filter((id) => !pendingDeliveryConfirmations.has(id) && !inFlightPeerDispatches.has(id));
    if (candidateIds.length === 0) return;
    const discardedAt = now();
    const enqueueRetry = (ids: readonly string[]): void => {
      for (const messageId of ids) {
        if (pendingDeliveryConfirmations.has(messageId)) continue;
        pendingPeerDiscardReconciles.set(`${params.sessionId}::${messageId}`, {
          sessionId: params.sessionId,
          messageId,
          discardedAt,
          attempts: 0,
        });
      }
      scheduleHostBackgroundConvergence();
    };
    let teamId: string | undefined;
    try {
      teamId = (await deps.resolveTeamContext(params.sessionId))?.teamId;
    } catch {
      enqueueRetry(candidateIds);
      return;
    }
    if (!teamId) {
      for (const messageId of candidateIds) {
        pendingPeerDiscardReconciles.delete(`${params.sessionId}::${messageId}`);
      }
      return;
    }
    try {
      const evidence = await collectDisconnectQueueEvidence([params.sessionId], { isolateSessionErrors: true });
      if (evidence.unavailableQueueSessionIds.includes(params.sessionId)) {
        enqueueRetry(candidateIds);
        return;
      }
      const exclude = new Set<string>([
        ...evidence.excludeMessageIds,
        ...collectLivePendingQueueClientIds([params.sessionId]),
      ]);
      const res = await deps.store.reconcileTombstonedPeerMessages({
        teamId,
        messageIds: candidateIds,
        ...(exclude.size > 0 ? { excludeClientIds: [...exclude] } : {}),
        ...(evidence.confirmedQueuedMessageIds.length > 0
          ? { confirmedQueuedMessageIds: evidence.confirmedQueuedMessageIds }
          : {}),
        restoredQueueSessionIds: evidence.restoredQueueSessionIds,
        now: discardedAt,
      });
      if (res.ok) {
        for (const messageId of candidateIds) {
          pendingPeerDiscardReconciles.delete(`${params.sessionId}::${messageId}`);
        }
        if (res.messages.length > 0 && checkEnabled() && deps.dispatchHostNotice) {
          await emitRemovedNoticesOnce(res.messages).catch(() => undefined);
        }
      } else {
        enqueueRetry(candidateIds);
      }
    } catch {
      enqueueRetry(candidateIds);
    }
  }

  async function reconcileDiscardedReviewNotice(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    errorCode?: string;
  }): Promise<void> {
    if ((!checkEnabled() && checkEnvMode() !== 'on') || isOrcaPeerDeliveryItem(params.item)) return;
    const reviewClientId = resolveOrcaReviewNoticeClientId(params.item);
    if (!reviewClientId) return;
    const reviewRef = parseReviewNoticeClientId(reviewClientId);
    if (!reviewRef) return;
    const confirmKey = `${params.sessionId}::${reviewClientId}`;
    if (pendingReviewReceiptConfirms.has(confirmKey)) {
      pendingReviewReceiptDiscards.delete(confirmKey);
      return;
    }
    const errorCode = params.errorCode ?? 'DELIVERY_REMOVED';
    const discardedAt = now();
    const enqueueDiscardRetry = (): void => {
      if (pendingReviewReceiptConfirms.has(confirmKey)) return;
      pendingReviewReceiptDiscards.set(confirmKey, {
        sessionId: params.sessionId,
        clientId: reviewClientId,
        reportMessageId: reviewRef.reportMessageId,
        correctionId: reviewRef.correctionId,
        recipient: reviewRef.recipient,
        errorCode,
        discardedAt,
        attempts: 0,
      });
      scheduleHostBackgroundConvergence();
    };
    const handoffCheck = await deps.store
      .hasConfirmedUserHandoff({ sessionId: params.sessionId, clientId: reviewClientId })
      .catch(() => ({ ok: false as const }));
    if (!handoffCheck.ok) {
      enqueueDiscardRetry();
      return;
    }
    if (handoffCheck.confirmed) {
      pendingReviewReceiptDiscards.delete(confirmKey);
      return;
    }
    let targetCtx: OrcaPeerTeamMemberContext | null;
    try {
      targetCtx = await deps.resolveTeamContext(params.sessionId);
    } catch {
      enqueueDiscardRetry();
      return;
    }
    if (!targetCtx?.teamId) {
      pendingReviewReceiptDiscards.delete(confirmKey);
      return;
    }
    deliveredHostNoticeKeys.delete(confirmKey);
    unknownHostNoticeKeys.delete(confirmKey);
    try {
      const saved = await deps.store.recordReviewNoticeReceipt({
        teamId: targetCtx.teamId,
        reportMessageId: reviewRef.reportMessageId,
        correctionId: reviewRef.correctionId,
        recipient: reviewRef.recipient,
        clientId: reviewClientId,
        targetSessionId: params.sessionId,
        state: 'rejected',
        errorCode,
        now: discardedAt,
      });
      if (saved.ok || saved.errorCode === 'TARGET_SESSION_MISMATCH' || saved.errorCode === 'NOT_FOUND') {
        pendingReviewReceiptDiscards.delete(confirmKey);
      } else {
        enqueueDiscardRetry();
      }
    } catch {
      enqueueDiscardRetry();
    }
  }

  async function emitVoidNoticesWithOutcome(records: OrcaTeamMessageRecord[]): Promise<{
    notifiedIds: string[];
    closedWithoutWakeIds: string[];
    hadRetryableFailure: boolean;
  }> {
    if (!deps.notifyVoidedMessages && !deps.dispatchHostNotice) {
      return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: false };
    }
    const candidates = records.filter(
      (rec) =>
        rec.deliveryStatus === 'voided_disconnected'
        && rec.voidNotifiedAt === null
        && !inFlightVoidNoticeIds.has(rec.id)
        && !pendingDeliveryConfirmations.has(rec.id),
    );
    if (candidates.length === 0) {
      return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: false };
    }
    const candidateIds = [...new Set(candidates.map((rec) => rec.id))];
    for (const id of candidateIds) inFlightVoidNoticeIds.add(id);
    const failedTeams = new Set<string>();
    try {
      const fresh = await deps.store.inspectPeerQueueItems({
        messageIds: candidateIds,
        voidStale: false,
        now: now(),
      });
      const verified = fresh
        .map((entry) => entry.message)
        .filter(
          (rec): rec is OrcaTeamMessageRecord =>
            rec !== null
            && rec.deliveryStatus === 'voided_disconnected'
            && rec.voidNotifiedAt === null
            && !pendingDeliveryConfirmations.has(rec.id),
        );
      if (verified.length === 0) {
        return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: false };
      }

      const deliveredRecords: OrcaTeamMessageRecord[] = [];
      const markableIds: string[] = [];
      const closedWithoutWakeIds: string[] = [];
      if (deps.dispatchHostNotice) {
        for (const rec of verified) {
          const reasonCode = rec.errorCode ?? 'LINK_DISCONNECTED';
          const reasonMessage = rec.errorMessage ?? 'Peer link was disconnected';
          const rawContent =
            `Peer message ${rec.id} to ${rec.recipientSessionId} was voided (${reasonCode}): ${reasonMessage}`;
          const agentText =
            `[Orca Host Notice (kind: voided_peer_message, message_id: ${rec.id}, recipient: ${rec.recipientSessionId}, reason: ${reasonCode}` +
            `${rec.assignmentId ? `, assignment_id: ${rec.assignmentId}` : ''})]\n` +
            `${rawContent}`;
          try {
            const res = await deliverHostNoticeOnce({
              targetSessionId: rec.senderSessionId,
              clientId: `orca-peer-void:${rec.id}`,
              rawContent,
              agentText,
              senderLabel: 'Orca Host',
              context: `peer_void_notice/${rec.id}`,
            });
            if (res.ok) {
              deliveredRecords.push(rec);
              markableIds.push(rec.id);
              if (res.skippedInactive) {
                closedWithoutWakeIds.push(rec.id);
              }
            } else if (res.errorCode === 'DELIVERY_REMOVED') {
              markableIds.push(rec.id);
              closedWithoutWakeIds.push(rec.id);
            } else {
              failedTeams.add(rec.teamId);
            }
          } catch {
            failedTeams.add(rec.teamId);
          }
        }
      } else {
        deliveredRecords.push(...verified);
        for (const rec of verified) {
          markableIds.push(rec.id);
          closedWithoutWakeIds.push(rec.id);
        }
      }

      if (deliveredRecords.length > 0 && deps.notifyVoidedMessages) {
        await deps.notifyVoidedMessages(
          deliveredRecords.map((rec) => ({
            teamId: rec.teamId,
            messageId: rec.id,
            senderSessionId: rec.senderSessionId,
            recipientSessionId: rec.recipientSessionId,
            reasonCode: rec.errorCode ?? 'LINK_DISCONNECTED',
            reasonMessage: rec.errorMessage ?? 'Peer link was disconnected',
          })),
        );
      }

      let markedIds: string[] = [];
      if (markableIds.length > 0) {
        try {
          await deps.store.markVoidNotified({
            messageIds: markableIds,
            now: now(),
          });
          markedIds = markableIds;
        } catch {
          for (const rec of verified) {
            if (markableIds.includes(rec.id)) failedTeams.add(rec.teamId);
          }
        }
      }

      if (failedTeams.size > 0 && deps.dispatchHostNotice) {
        for (const teamId of failedTeams) {
          if (!pendingVoidNoticeTeams.has(teamId)) {
            pendingVoidNoticeTeams.set(teamId, 0);
          }
        }
        scheduleHostBackgroundConvergence();
      }
      return {
        notifiedIds: markedIds,
        closedWithoutWakeIds,
        hadRetryableFailure: failedTeams.size > 0,
      };
    } catch {
      if (deps.dispatchHostNotice) {
        for (const rec of candidates) {
          if (!pendingVoidNoticeTeams.has(rec.teamId)) {
            pendingVoidNoticeTeams.set(rec.teamId, 0);
          }
        }
        scheduleHostBackgroundConvergence();
      }
      return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: true };
    } finally {
      for (const id of candidateIds) inFlightVoidNoticeIds.delete(id);
    }
  }

  async function emitVoidNoticesOnce(records: OrcaTeamMessageRecord[]): Promise<string[]> {
    const outcome = await emitVoidNoticesWithOutcome(records);
    return outcome.notifiedIds;
  }

  async function flushPendingVoidNoticesWithOutcome(params?: {
    teamId?: string;
    limit?: number;
  }): Promise<{ notifiedMessageIds: string[]; hadRetryableFailure: boolean }> {
    if (!checkEnabled() || (!deps.notifyVoidedMessages && !deps.dispatchHostNotice)) {
      return { notifiedMessageIds: [], hadRetryableFailure: false };
    }
    if (params?.limit !== undefined) {
      const pending = await deps.store.listPendingVoidNotices(params);
      const outcome = await emitVoidNoticesWithOutcome(pending);
      return {
        notifiedMessageIds: outcome.notifiedIds,
        hadRetryableFailure: outcome.hadRetryableFailure,
      };
    }
    const PAGE_SIZE = 200;
    const notifiedMessageIds: string[] = [];
    let hadRetryableFailure = false;
    let afterCursor: { createdAt: number; id: string } | undefined;
    for (;;) {
      const pending = await deps.store.listPendingVoidNotices({
        ...(params?.teamId ? { teamId: params.teamId } : {}),
        limit: PAGE_SIZE,
        ...(afterCursor ? { afterCursor } : {}),
      });
      if (pending.length === 0) break;
      const last = pending[pending.length - 1]!;
      const nextCursor = { createdAt: last.createdAt, id: last.id };
      const outcome = await emitVoidNoticesWithOutcome(pending);
      notifiedMessageIds.push(...outcome.notifiedIds);
      if (outcome.hadRetryableFailure) hadRetryableFailure = true;
      if (pending.length < PAGE_SIZE) break;
      if (
        afterCursor
        && afterCursor.createdAt === nextCursor.createdAt
        && afterCursor.id === nextCursor.id
      ) {
        break;
      }
      afterCursor = nextCursor;
    }
    return { notifiedMessageIds, hadRetryableFailure };
  }

  async function flushPendingVoidNotices(params?: {
    teamId?: string;
    limit?: number;
  }): Promise<{ notifiedMessageIds: string[] }> {
    if (!checkEnabled() || (!deps.notifyVoidedMessages && !deps.dispatchHostNotice)) {
      return { notifiedMessageIds: [] };
    }
    await flushPendingDeliveryConfirmations();
    const outcome = await flushPendingVoidNoticesWithOutcome(params);
    return { notifiedMessageIds: outcome.notifiedMessageIds };
  }

  async function emitRemovedNoticesOnce(
    records: OrcaTeamMessageRecord[],
  ): Promise<{ notifiedIds: string[]; closedWithoutWakeIds: string[]; hadRetryableFailure: boolean }> {
    if (!checkEnabled() || !deps.dispatchHostNotice) {
      return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: false };
    }
    const candidates = records.filter(
      (rec) =>
        rec.channelKind === 'peer'
        && rec.expectsReply
        && rec.deliveryStatus === 'rejected'
        && rec.errorCode === 'DELIVERY_REMOVED'
        && rec.voidNotifiedAt === null
        && !inFlightRemovedNoticeIds.has(rec.id)
        && !pendingDeliveryConfirmations.has(rec.id),
    );
    if (candidates.length === 0) {
      return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: false };
    }
    const candidateIds = [...new Set(candidates.map((rec) => rec.id))];
    for (const id of candidateIds) inFlightRemovedNoticeIds.add(id);
    const failedTeams = new Set<string>();
    try {
      const fresh = await deps.store.inspectPeerQueueItems({
        messageIds: candidateIds,
        voidStale: false,
        now: now(),
      });
      const verified = fresh
        .map((entry) => entry.message)
        .filter(
          (rec): rec is OrcaTeamMessageRecord =>
            rec !== null
            && rec.channelKind === 'peer'
            && rec.expectsReply
            && rec.deliveryStatus === 'rejected'
            && rec.errorCode === 'DELIVERY_REMOVED'
            && rec.voidNotifiedAt === null
            && !pendingDeliveryConfirmations.has(rec.id),
        );
      if (verified.length === 0) {
        return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: false };
      }

      const settledAssignmentsByKey = new Map<string, OrcaLeadAssignmentSettlementState>();
      const assignmentLookupBySender = new Map<string, { teamId: string; senderSessionId: string; ids: Set<string> }>();
      for (const rec of verified) {
        if (!rec.assignmentId) continue;
        const key = assignmentSettlementKey(rec.teamId, rec.senderSessionId, rec.assignmentId);
        const mem = recordedAssignmentSettlements.get(key);
        const storedOnRow = rec.references?.leadAssignmentSettlement;
        const merged = mergeSettlementState(mem, storedOnRow);
        if (merged) settledAssignmentsByKey.set(key, merged);
        const senderKey = `${rec.teamId}::${rec.senderSessionId}`;
        let group = assignmentLookupBySender.get(senderKey);
        if (!group) {
          group = { teamId: rec.teamId, senderSessionId: rec.senderSessionId, ids: new Set<string>() };
          assignmentLookupBySender.set(senderKey, group);
        }
        group.ids.add(rec.assignmentId);
      }
      if (deps.store.getLeadAssignmentSettlements) {
        for (const group of assignmentLookupBySender.values()) {
          const storedMap = await deps.store
            .getLeadAssignmentSettlements({
              teamId: group.teamId,
              senderSessionId: group.senderSessionId,
              assignmentIds: [...group.ids],
            })
            .catch(() => ({} as Record<string, OrcaLeadAssignmentSettlementState>));
          for (const [aid, stored] of Object.entries(storedMap)) {
            const key = assignmentSettlementKey(group.teamId, group.senderSessionId, aid);
            const merged = mergeSettlementState(settledAssignmentsByKey.get(key), stored);
            if (merged) settledAssignmentsByKey.set(key, merged);
          }
        }
      }

      const handledIds: string[] = [];
      const closedWithoutWakeIds: string[] = [];
      for (const rec of verified) {
        if (rec.assignmentId) {
          const key = assignmentSettlementKey(rec.teamId, rec.senderSessionId, rec.assignmentId);
          if (settledAssignmentsByKey.get(key) === 'settled') {
            handledIds.push(rec.id);
            closedWithoutWakeIds.push(rec.id);
            continue;
          }
        }
        const reasonCode = rec.errorCode ?? 'DELIVERY_REMOVED';
        const reasonMessage = rec.errorMessage ?? 'Peer message was removed before delivery confirmation';
        const rawContent =
          `Peer message ${rec.id} to ${rec.recipientSessionId} was removed before delivery (${reasonCode}): ${reasonMessage}`;
        const agentText =
          `[Orca Host Notice (kind: peer_delivery_removed, message_id: ${rec.id}, recipient: ${rec.recipientSessionId}, reason: ${reasonCode}` +
          `${rec.assignmentId ? `, assignment_id: ${rec.assignmentId}` : ''})]\n` +
          `${rawContent}`;
        try {
          const res = await deliverHostNoticeOnce({
            targetSessionId: rec.senderSessionId,
            clientId: `orca-peer-removed:${rec.id}`,
            rawContent,
            agentText,
            senderLabel: 'Orca Host',
            context: `peer_removed_notice/${rec.id}`,
          });
          if (res.ok) {
            handledIds.push(rec.id);
            if (res.skippedInactive) {
              closedWithoutWakeIds.push(rec.id);
            }
          } else if (res.errorCode === 'DELIVERY_REMOVED') {
            handledIds.push(rec.id);
            closedWithoutWakeIds.push(rec.id);
          } else {
            failedTeams.add(rec.teamId);
          }
        } catch {
          failedTeams.add(rec.teamId);
        }
      }

      let markedIds: string[] = [];
      if (handledIds.length > 0) {
        try {
          const marked = await deps.store.markRemovedNotified({
            messageIds: handledIds,
            now: now(),
          });
          markedIds = marked.claimedIds;
          const markedSet = new Set(markedIds);
          for (const rec of verified) {
            if (handledIds.includes(rec.id) && !markedSet.has(rec.id)) {
              failedTeams.add(rec.teamId);
            }
          }
        } catch {
          for (const rec of verified) {
            if (handledIds.includes(rec.id)) failedTeams.add(rec.teamId);
          }
        }
      }

      if (failedTeams.size > 0) {
        for (const teamId of failedTeams) {
          if (!pendingRemovedNoticeTeams.has(teamId)) {
            pendingRemovedNoticeTeams.set(teamId, 0);
          }
        }
        scheduleHostBackgroundConvergence();
      }
      return { notifiedIds: markedIds, closedWithoutWakeIds, hadRetryableFailure: failedTeams.size > 0 };
    } catch {
      for (const rec of candidates) {
        if (!pendingRemovedNoticeTeams.has(rec.teamId)) {
          pendingRemovedNoticeTeams.set(rec.teamId, 0);
        }
      }
      scheduleHostBackgroundConvergence();
      return { notifiedIds: [], closedWithoutWakeIds: [], hadRetryableFailure: true };
    } finally {
      for (const id of candidateIds) inFlightRemovedNoticeIds.delete(id);
    }
  }

  async function flushPendingRemovedNotices(params?: {
    teamId?: string;
    limit?: number;
  }): Promise<{ notifiedMessageIds: string[]; hadRetryableFailure: boolean }> {
    if (!checkEnabled() || !deps.dispatchHostNotice) {
      return { notifiedMessageIds: [], hadRetryableFailure: false };
    }
    if (params?.limit !== undefined) {
      const pending = await deps.store.listPendingRemovedNotices(params);
      const outcome = await emitRemovedNoticesOnce(pending);
      return {
        notifiedMessageIds: outcome.notifiedIds,
        hadRetryableFailure: outcome.hadRetryableFailure,
      };
    }
    const PAGE_SIZE = 200;
    const notifiedMessageIds: string[] = [];
    let hadRetryableFailure = false;
    let afterCursor: { createdAt: number; id: string } | undefined;
    for (;;) {
      const pending = await deps.store.listPendingRemovedNotices({
        ...(params?.teamId ? { teamId: params.teamId } : {}),
        limit: PAGE_SIZE,
        ...(afterCursor ? { afterCursor } : {}),
      });
      if (pending.length === 0) break;
      const last = pending[pending.length - 1]!;
      const nextCursor = { createdAt: last.createdAt, id: last.id };
      const outcome = await emitRemovedNoticesOnce(pending);
      notifiedMessageIds.push(...outcome.notifiedIds);
      if (outcome.hadRetryableFailure) hadRetryableFailure = true;
      if (pending.length < PAGE_SIZE) break;
      if (
        afterCursor
        && afterCursor.createdAt === nextCursor.createdAt
        && afterCursor.id === nextCursor.id
      ) {
        break;
      }
      afterCursor = nextCursor;
    }
    return { notifiedMessageIds, hadRetryableFailure };
  }

  async function emitPendingReviewNoticesForTeam(
    teamId: string,
    opts?: { onlyCorrectionId?: string; onlyReportId?: string },
  ): Promise<{ notifiedKeys: string[]; receipts: OrcaPendingReviewNoticeResult[] }> {
    if (!deps.dispatchHostNotice) return { notifiedKeys: [], receipts: [] };
    const graphData = await deps.store.listTeamPeerGraph({ teamId, mode: 'review' });
    const graph = analyzeTeamPeerGraph(graphData.links, graphData.messages);
    const reviews = graph.computePendingReportReviews();
    const notifiedKeys: string[] = [];
    const receipts: OrcaPendingReviewNoticeResult[] = [];
    const isActualDelivery = (res: HostNoticeDeliveryResult): boolean =>
      res.ok && res.state !== 'skipped_inactive';
    const toReceipt = (
      recipient: OrcaReviewNoticeRecipientRole,
      targetSessionId: string,
      clientId: string,
      res: HostNoticeDeliveryResult,
      updatedAt: number,
    ): OrcaReviewNoticeRecipientReceipt => ({
      recipient,
      targetSessionId,
      clientId,
      state: res.state,
      queuePosition: res.ok ? (res.queuePosition ?? null) : null,
      ...(res.ok && res.held ? { held: true } : {}),
      deduplicated: res.ok ? res.deduplicated : false,
      errorCode: res.ok ? null : res.errorCode,
      updatedAt,
    });
    for (const review of reviews) {
      if (
        opts?.onlyReportId
        && review.report.id !== opts.onlyReportId
        && review.report.requestId !== opts.onlyReportId
      ) {
        continue;
      }
      for (const corr of review.pendingCorrections) {
        if (opts?.onlyCorrectionId && corr.id !== opts.onlyCorrectionId) continue;
        const shadowedByNewerBranchReport = reviews.some(
          (other) =>
            other.report.id !== review.report.id
            && other.report.senderSessionId === review.report.senderSessionId
            && other.pendingCorrections.some((c) => c.id === corr.id)
            && graph.reportRevisionAncestors(other.report).has(review.report.id),
        );
        if (shadowedByNewerBranchReport) continue;
        const reviewKey = `${review.report.id}:${corr.id}`;
        const summary = formatBoundedReviewSummary(corr.body);
        const rawContent =
          `Report ${review.report.requestId} needs review: adopted message ${corr.correctsMessageId ?? ''} ` +
          `was corrected by ${corr.id} (summary: ${summary}).`;
        const leadAgentText =
          `[Orca Host Notice (kind: report_review_needed, report_id: ${review.report.requestId}, ` +
          `report_message_id: ${review.report.id}, correction_id: ${corr.id}, ` +
          `corrects_message_id: ${corr.correctsMessageId ?? ''})]\n` +
          `${rawContent} Use team message detail lookup with ${corr.id} for full text if needed.`;
        const reporterAgentText =
          `[Orca Host Notice (kind: report_review_needed, report_id: ${review.report.requestId}, ` +
          `report_message_id: ${review.report.id}, correction_id: ${corr.id}, ` +
          `corrects_message_id: ${corr.correctsMessageId ?? ''})]\n` +
          `${rawContent} Please review ${corr.id} and submit an updated report correcting ${review.report.id}.`;

        const storedPair = review.report.references?.reviewNotices?.[corr.id];
        const leadClientId = `orca-peer-review:${reviewKey}:lead`;
        const reporterClientId = `orca-peer-review:${reviewKey}:reporter`;

        const deliverAndRecord = async (
          recipient: OrcaReviewNoticeRecipientRole,
          targetSessionId: string,
          clientId: string,
          agentText: string,
          storedReceipt?: OrcaReviewNoticeStoredReceipt,
        ): Promise<{ res: HostNoticeDeliveryResult; receipt: OrcaReviewNoticeRecipientReceipt }> => {
          let inFlightPersisted = false;
          const res = await deliverHostNoticeOnce({
            targetSessionId,
            targetRole: recipient === 'lead' ? 'lead' : 'worker',
            clientId,
            rawContent,
            agentText,
            senderLabel: 'Orca Host',
            context: `peer_report_review/${reviewKey}/${recipient}`,
            storedReceipt,
            beforeDispatch: async () => {
              try {
                const preRes = await deps.store.recordReviewNoticeReceipt({
                  teamId,
                  reportMessageId: review.report.id,
                  correctionId: corr.id,
                  recipient,
                  clientId,
                  targetSessionId,
                  state: 'unknown',
                  errorCode: 'DISPATCH_IN_FLIGHT',
                  now: now(),
                });
                if (!preRes.ok) {
                  return {
                    ok: false as const,
                    errorCode: preRes.errorCode ?? 'RECEIPT_PERSIST_FAILED',
                  };
                }
                inFlightPersisted = true;
                return { ok: true as const };
              } catch {
                return { ok: false as const, errorCode: 'RECEIPT_PERSIST_FAILED' };
              }
            },
          });
          const ts = now();
          if (res.ok || (!res.writeAbortedBeforeDispatch && !res.skipReceiptOverwrite)) {
            await deps.store
              .recordReviewNoticeReceipt({
                teamId,
                reportMessageId: review.report.id,
                correctionId: corr.id,
                recipient,
                clientId,
                targetSessionId,
                state: res.state,
                errorCode: res.ok ? null : res.errorCode,
                ...(inFlightPersisted && res.state !== 'unknown' && (res.ok || !res.deliveryUnknown)
                  ? { allowResolveInFlight: true }
                  : {}),
                now: ts,
              })
              .catch(() => undefined);
          }
          return {
            res,
            receipt: toReceipt(recipient, targetSessionId, clientId, res, ts),
          };
        };

        const [leadOutcome, reporterOutcome] = await Promise.all([
          deliverAndRecord(
            'lead',
            review.report.recipientSessionId,
            leadClientId,
            leadAgentText,
            storedPair?.lead,
          ),
          deliverAndRecord(
            'reporter',
            review.report.senderSessionId,
            reporterClientId,
            reporterAgentText,
            storedPair?.reporter,
          ),
        ]);

        receipts.push({
          reviewKey,
          reportId: review.report.requestId,
          reportMessageId: review.report.id,
          correctionId: corr.id,
          correctsMessageId: corr.correctsMessageId ?? null,
          summary,
          lead: leadOutcome.receipt,
          reporter: reporterOutcome.receipt,
        });

        if (
          leadOutcome.res.ok
          && reporterOutcome.res.ok
          && (isActualDelivery(leadOutcome.res) || isActualDelivery(reporterOutcome.res))
        ) {
          notifiedKeys.push(reviewKey);
        }
      }
    }
    return { notifiedKeys, receipts };
  }

  function discardFromCoordinator(sessionId: string, clientId: string): void {
    const coordinator = deps.getCoordinator();
    if (!coordinator) return;
    if (coordinator.hasPendingQueueItem(sessionId, clientId)) {
      coordinator.remove(sessionId, clientId);
    }
  }

  async function setTeamLinks(params: {
    teamId: string;
    actor: OrcaTeamLinkDecisionSource;
    changes: Array<{
      memberASessionId: string;
      memberBSessionId: string;
      action: 'connect' | 'disconnect';
      expectedLink?: OrcaLinkExpectedState;
      expectedVoidableMessageIds?: string[];
      expectedUncertainMessageIds?: string[];
    }>;
    assertWrite?: () => void;
  }) {
    let writeAdmissionRejected = false;
    const checkWriteAdmission = params.assertWrite
      ? () => {
          try {
            params.assertWrite!();
          } catch (err) {
            writeAdmissionRejected = true;
            throw err;
          }
        }
      : undefined;
    checkWriteAdmission?.();
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    const roster = await deps.resolveTeamById(params.teamId);
    checkWriteAdmission?.();
    if (!roster || roster.status !== 'active') {
      return { ok: false as const, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
    }
    try {
      await reconcileMissedDisableOnTakeover({
        teamId: params.teamId,
        strict: true,
        ...(checkWriteAdmission ? { assertWrite: checkWriteAdmission } : {}),
      });
    } catch (err) {
      if (writeAdmissionRejected) {
        throw err;
      }
      checkWriteAdmission?.();
      return {
        ok: false as const,
        errorCode: 'DISABLE_CLEANUP_PENDING',
        message: 'Pending peer collaboration disable cleanup could not be completed; retry later',
      };
    }
    checkWriteAdmission?.();
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    const workerBySession = new Map(roster.workers.map((w) => [w.sessionId, w]));
    for (const change of params.changes) {
      if (change.memberASessionId === change.memberBSessionId) {
        return { ok: false as const, errorCode: 'INVALID_PAIR', message: 'Cannot link a worker to itself' };
      }
      const wA = workerBySession.get(change.memberASessionId);
      const wB = workerBySession.get(change.memberBSessionId);
      if (
        !wA
        || !wB
        || !isWorkerActiveStatus(wA.status, wA.archived)
        || !isWorkerActiveStatus(wB.status, wB.archived)
      ) {
        return { ok: false as const, errorCode: 'INVALID_MEMBER', message: 'Both endpoints must be active workers in this team' };
      }
      if (change.action === 'connect') {
        if (wA.isRemote || wB.isRemote) {
          return {
            ok: false as const,
            errorCode: 'CROSS_DEVICE_UNSUPPORTED',
            message: 'Cross-device peer collaboration links are not enabled in this phase',
          };
        }
        if (!wA.supportsPeerCollab || !wB.supportsPeerCollab) {
          return {
            ok: false as const,
            errorCode: 'UNSUPPORTED_CAPABILITY',
            message: 'One or more workers do not support peer collaboration',
          };
        }
      }
    }
    await flushPendingDeliveryConfirmations();
    checkWriteAdmission?.();
    const hasPreconditions = params.changes.some(
      (change) =>
        change.expectedLink !== undefined
        || change.expectedVoidableMessageIds !== undefined
        || change.expectedUncertainMessageIds !== undefined,
    );
    const disconnectedSessions = new Set<string>();
    for (const change of params.changes) {
      if (change.action === 'disconnect') {
        disconnectedSessions.add(change.memberASessionId);
        disconnectedSessions.add(change.memberBSessionId);
      }
    }
    let disconnectEvidence: {
      excludeMessageIds: string[];
      confirmedQueuedMessageIds: string[];
      restoredQueueSessionIds?: string[];
    };
    if (disconnectedSessions.size > 0) {
      try {
        disconnectEvidence = await collectDisconnectQueueEvidence(disconnectedSessions, {
          strict: hasPreconditions,
        });
      } catch (err) {
        checkWriteAdmission?.();
        return {
          ok: false as const,
          errorCode: 'QUEUE_EVIDENCE_UNAVAILABLE',
          message:
            err instanceof Error && err.message
              ? err.message
              : 'Queue evidence could not be read reliably',
        };
      }
    } else {
      disconnectEvidence = {
        excludeMessageIds: [...pendingDeliveryConfirmations.keys(), ...inFlightPeerDispatches],
        confirmedQueuedMessageIds: [],
      };
    }
    checkWriteAdmission?.();
    const res = await deps.store.setLinksBatch({
      teamId: params.teamId,
      actor: params.actor,
      changes: params.changes,
      ...(disconnectEvidence.excludeMessageIds.length > 0
        ? { excludeMessageIds: disconnectEvidence.excludeMessageIds }
        : {}),
      ...(disconnectEvidence.confirmedQueuedMessageIds.length > 0
        ? { confirmedQueuedMessageIds: disconnectEvidence.confirmedQueuedMessageIds }
        : {}),
      ...(disconnectEvidence.restoredQueueSessionIds !== undefined
        ? { restoredQueueSessionIds: disconnectEvidence.restoredQueueSessionIds }
        : {}),
      now: now(),
    });
    if (!res.ok) {
      return {
        ok: false as const,
        errorCode: res.errorCode,
        message: res.message,
        ...(res.lockedPair ? { lockedPair: res.lockedPair } : {}),
        ...(res.conflicts ? { conflicts: res.conflicts } : {}),
      };
    }
    const voidedMessages = res.voidedMessages ?? [];
    for (const msg of voidedMessages) {
      discardFromCoordinator(msg.recipientSessionId, msg.id);
    }
    await emitVoidNoticesOnce(voidedMessages);
    if (res.reconciledRemovedMessages?.length) {
      await emitRemovedNoticesOnce(res.reconciledRemovedMessages).catch(() => undefined);
    }
    return {
      ok: true as const,
      links: res.links ?? [],
      voidedMessages,
      ...(res.preconditionsEnforced ? { preconditionsEnforced: true } : {}),
    };
  }

  async function listTeamLinks(params: {
    teamId: string;
    memberSessionId?: string;
    activeOnly?: boolean;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled', links: [] as [] };
    }
    const links = await deps.store.listLinks(params);
    return { ok: true as const, links };
  }

  async function sendPeerMessage(params: {
    teamId?: string;
    senderSessionId: string;
    recipientSessionId: string;
    requestId: string;
    messageKind?: OrcaPeerMessageKind;
    expectsReply?: boolean;
    replyToMessageId?: string;
    replyToMessageIds?: string[];
    correctsMessageId?: string;
    assignmentId?: string | null;
    body: string;
    delivery?: OrcaTeamMessageDeliveryMode;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    await flushPendingDeliveryConfirmations();
    const body = params.body.trim();
    if (!body) {
      return { ok: false as const, errorCode: 'EMPTY_MESSAGE', message: 'Peer message body cannot be empty' };
    }
    const [senderCtx, recipientCtx] = await Promise.all([
      deps.resolveTeamContext(params.senderSessionId),
      deps.resolveTeamContext(params.recipientSessionId),
    ]);
    if (
      !senderCtx
      || !recipientCtx
      || senderCtx.role !== 'worker'
      || recipientCtx.role !== 'worker'
      || senderCtx.teamId !== recipientCtx.teamId
      || (params.teamId && senderCtx.teamId !== params.teamId)
    ) {
      return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message: 'Sender and recipient must be active workers in the same team' };
    }
    if (senderCtx.teamStatus && senderCtx.teamStatus !== 'active') {
      return { ok: false as const, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
    }
    if (
      !isWorkerActiveStatus(senderCtx.workerStatus, senderCtx.archived)
      || !isWorkerActiveStatus(recipientCtx.workerStatus, recipientCtx.archived)
    ) {
      return { ok: false as const, errorCode: 'MEMBER_INACTIVE', message: 'Sender or recipient worker is inactive' };
    }
    if (senderCtx.isRemote || recipientCtx.isRemote) {
      return { ok: false as const, errorCode: 'CROSS_DEVICE_UNSUPPORTED', message: 'Cross-device peer messaging is unsupported' };
    }
    if (senderCtx.supportsPeerCollab === false || recipientCtx.supportsPeerCollab === false) {
      return { ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Peer runtime does not support peer collaboration' };
    }
    try {
      await reconcileMissedDisableOnTakeover({ teamId: senderCtx.teamId, strict: true });
    } catch {
      return {
        ok: false as const,
        retryable: true,
        errorCode: 'DISABLE_CLEANUP_PENDING',
        message: 'Pending peer collaboration disable cleanup could not be completed; retry later',
      };
    }
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }

    const replyToMessageIds = normalizeReplyIds(params.replyToMessageId, params.replyToMessageIds);
    const messageKind: OrcaPeerMessageKind =
      params.messageKind
      ?? (params.correctsMessageId
        ? 'correction'
        : replyToMessageIds.length > 0
          ? 'reply'
          : 'request');
    const expectsReply =
      params.expectsReply
      ?? (messageKind === 'request');
    const delivery: OrcaTeamMessageDeliveryMode = params.delivery ?? 'queue';

    let resolvedAssignmentId: string | null | undefined = params.assignmentId;
    if (
      resolvedAssignmentId === undefined
      && expectsReply
      && messageKind !== 'reply'
      && messageKind !== 'correction'
    ) {
      const coordinator = deps.getCoordinator();
      const activeSnap = coordinator?.getActiveTurnDeliveredInputs(params.senderSessionId) ?? null;
      const attribution = await resolveTurnLeadAssignments({
        sessionId: params.senderSessionId,
        deliveredTurn: activeSnap,
        teamId: senderCtx.teamId,
        maxAttempts: 2,
      });
      if (attribution.lookupFailed && attribution.enteredLeadAssignmentIds.length < 2) {
        return {
          ok: false as const,
          retryable: true as const,
          errorCode: 'ASSIGNMENT_LOOKUP_FAILED',
          message: 'Unable to determine turn assignment attribution due to temporary lookup failure; please retry',
        };
      }
      if (attribution.provenanceComplete && attribution.participatingLeadAssignmentIds.length === 1) {
        resolvedAssignmentId = attribution.participatingLeadAssignmentIds[0]!;
      }
    }

    const initialAssignmentSettlement =
      typeof resolvedAssignmentId === 'string' && resolvedAssignmentId.trim().length > 0
        ? recordedAssignmentSettlements.get(
            assignmentSettlementKey(senderCtx.teamId, params.senderSessionId, resolvedAssignmentId.trim()),
          )
        : undefined;
    const initialAssignmentReportCoverage =
      typeof resolvedAssignmentId === 'string' && resolvedAssignmentId.trim().length > 0
        ? recordedAssignmentReportCoverage.get(
            assignmentSettlementKey(senderCtx.teamId, params.senderSessionId, resolvedAssignmentId.trim()),
          )
        : undefined;

    const reserved = await deps.store.reservePeerMessage({
      teamId: senderCtx.teamId,
      senderSessionId: params.senderSessionId,
      recipientSessionId: params.recipientSessionId,
      requestId: params.requestId,
      messageKind,
      expectsReply,
      ...(replyToMessageIds.length ? { replyToMessageIds } : {}),
      ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
      ...(resolvedAssignmentId !== undefined ? { assignmentId: resolvedAssignmentId } : {}),
      ...(initialAssignmentSettlement ? { initialAssignmentSettlement } : {}),
      ...(initialAssignmentReportCoverage ? { initialAssignmentReportCoverage } : {}),
      body,
      deliveryMode: delivery,
      now: now(),
    });
    if (!reserved.ok) {
      return {
        ok: false as const,
        errorCode: reserved.errorCode,
        message: reserved.message,
        ...(reserved.existingMessage ? { existingMessage: reserved.existingMessage } : {}),
      };
    }
    const reservedMsg = reserved.message!;
    const effectiveMsg = reserved.effectiveMessage ?? reservedMsg;
    const terminalNonSuccessResult = (
      effective: OrcaTeamMessageRecord,
      deduplicated: boolean,
    ) => {
      if (
        effective.deliveryStatus !== 'rejected'
        && effective.deliveryStatus !== 'uncertain'
        && effective.deliveryStatus !== 'voided_disconnected'
        && effective.deliveryStatus !== 'cancelled'
      ) {
        return null;
      }
      const fallbackCode =
        effective.deliveryStatus === 'uncertain'
          ? 'DELIVERY_UNKNOWN'
          : effective.deliveryStatus === 'voided_disconnected'
            ? 'LINK_DISCONNECTED'
            : effective.deliveryStatus === 'cancelled'
              ? 'CANCELLED'
              : 'DELIVERY_REJECTED';
      const fallbackMessage =
        effective.deliveryStatus === 'voided_disconnected'
          ? 'Original peer message was voided after disconnect'
          : effective.deliveryStatus === 'cancelled'
            ? 'Original peer message was cancelled'
            : 'Original peer delivery did not succeed';
      return {
        ok: false as const,
        deduplicated,
        errorCode: effective.errorCode ?? fallbackCode,
        message: effective.errorMessage ?? fallbackMessage,
        record: effective,
        effectiveMessage: effective,
        existingMessage: reservedMsg,
      };
    };
    const dispatchAndFinalizePeerMessage = async (
      targetMsg: OrcaTeamMessageRecord,
      deduplicated: boolean,
    ): Promise<Awaited<ReturnType<OrcaPeerCollabHub['sendPeerMessage']>>> => {
      const dispatchKind: OrcaPeerMessageKind =
        targetMsg.messageKind === 'report' ? messageKind : targetMsg.messageKind;
      const dispatchReplyIds =
        targetMsg.replyToMessageIds.length > 0 ? targetMsg.replyToMessageIds : replyToMessageIds;
      const dispatchCorrectsId = targetMsg.correctsMessageId ?? params.correctsMessageId;
      const dispatchAssignmentId =
        targetMsg.assignmentId !== null ? targetMsg.assignmentId : resolvedAssignmentId;
      inFlightPeerDispatches.add(targetMsg.id);
      let dispatchResult: Awaited<ReturnType<OrcaPeerCollabHubDeps['dispatchPeerMessage']>>;
      let settledDispatch: Awaited<ReturnType<OrcaPeerCollabHubDeps['dispatchPeerMessage']>> | undefined;
      let dispatchThrew = false;
      try {
        dispatchResult = await deps.dispatchPeerMessage({
          targetSessionId: targetMsg.recipientSessionId,
          senderSessionId: targetMsg.senderSessionId,
          senderWorkerId: senderCtx.workerId,
          senderLabel: senderCtx.workerLabel ?? targetMsg.senderSessionId,
          messageId: targetMsg.id,
          linkEpoch: targetMsg.linkEpoch!,
          messageKind: dispatchKind,
          expectsReply: targetMsg.expectsReply,
          ...(dispatchReplyIds.length ? { replyToMessageIds: dispatchReplyIds } : {}),
          ...(dispatchCorrectsId ? { correctsMessageId: dispatchCorrectsId } : {}),
          ...(dispatchAssignmentId !== undefined ? { assignmentId: dispatchAssignmentId } : {}),
          body: targetMsg.body,
          delivery: targetMsg.deliveryMode,
        });
        settledDispatch = dispatchResult;
      } catch (err) {
        dispatchThrew = true;
        throw err;
      } finally {
        inFlightPeerDispatches.delete(targetMsg.id);
        if (checkEnabled() && (dispatchThrew || !settledDispatch?.ok || settledDispatch.mode === 'dispatched')) {
          emitBoardChanged({
            kind: 'queue_changed',
            teamId: senderCtx.teamId,
            sessionId: targetMsg.recipientSessionId,
          });
        }
      }

      if (dispatchResult.ok) {
        const nextStatus =
          dispatchResult.mode === 'steered' || dispatchResult.mode === 'dispatched'
            ? 'accepted'
            : dispatchResult.steerFallbackReason === 'STEER_UNCERTAIN'
              ? 'uncertain'
              : 'queued';
        const confirmedAt = now();
        let pendingConfirmEntry: { messageId: string; confirmedAt: number; attempts: number } | undefined;
        if (nextStatus === 'accepted') {
          pendingConfirmEntry = { messageId: targetMsg.id, confirmedAt, attempts: 0 };
          pendingDeliveryConfirmations.set(targetMsg.id, pendingConfirmEntry);
        }
        let finalMsg = targetMsg;
        try {
          const finalized = await deps.store.finalizeDelivery({
            id: targetMsg.id,
            nextStatus,
            ...(nextStatus === 'accepted' ? { allowFromVoidedOrUncertain: true } : {}),
            ...(nextStatus === 'uncertain' ? { errorCode: 'DELIVERY_UNKNOWN', errorMessage: 'Peer steer outcome unknown' } : {}),
            now: confirmedAt,
          });
          if (finalized.ok && finalized.message) {
            finalMsg = finalized.message;
          }
          if (
            pendingConfirmEntry
            && finalized.ok
            && pendingDeliveryConfirmations.get(targetMsg.id) === pendingConfirmEntry
          ) {
            pendingDeliveryConfirmations.delete(targetMsg.id);
          }
        } catch (err) {
          if (nextStatus !== 'accepted') throw err;
          finalMsg = { ...targetMsg, deliveryStatus: 'accepted', updatedAt: confirmedAt };
        }
        const finalizeStillPending = Boolean(
          pendingConfirmEntry
          && pendingDeliveryConfirmations.get(targetMsg.id) === pendingConfirmEntry,
        );
        if (finalizeStillPending) {
          finalMsg = { ...targetMsg, deliveryStatus: 'accepted', updatedAt: confirmedAt };
          await deps.store
            .markPeerUserMessageConfirmed({
              sessionId: targetMsg.recipientSessionId,
              clientId: targetMsg.id,
            })
            .catch(() => undefined);
          scheduleHostBackgroundConvergence();
        }
        if (nextStatus === 'queued' && finalMsg.deliveryStatus === 'queued') {
          const staleVoided = await deps.store.voidIfLinkStale({
            messageId: targetMsg.id,
            now: now(),
          }).catch(() => null);
          if (staleVoided) {
            discardFromCoordinator(targetMsg.recipientSessionId, targetMsg.id);
            await emitVoidNoticesOnce([staleVoided]);
            return {
              ok: false as const,
              deduplicated,
              errorCode: staleVoided.errorCode ?? 'LINK_DISCONNECTED',
              message: staleVoided.errorMessage ?? 'Peer link was disconnected',
              record: staleVoided,
              effectiveMessage: staleVoided,
              existingMessage: reservedMsg,
            };
          }
        }
        const nonSuccessFinal = terminalNonSuccessResult(finalMsg, deduplicated);
        if (nonSuccessFinal) return nonSuccessFinal;
        if (nextStatus === 'uncertain') {
          return {
            ok: false as const,
            deduplicated,
            errorCode: 'DELIVERY_UNKNOWN',
            message: 'Peer steer outcome unknown',
            record: finalMsg,
            effectiveMessage: finalMsg,
            existingMessage: reservedMsg,
          };
        }
        if (
          !finalizeStillPending
          && finalMsg.messageKind === 'correction'
          && finalMsg.correctsMessageId
          && (finalMsg.deliveryStatus === 'accepted' || finalMsg.deliveryStatus === 'queued')
        ) {
          await emitReviewNoticesWithRetry(senderCtx.teamId, { onlyCorrectionId: finalMsg.id });
        }
        if (finalMsg.expectsReply && finalMsg.assignmentId) {
          const cancelledSet = cancelledWaitingAssignmentsBySender.get(finalMsg.senderSessionId);
          if (cancelledSet) {
            cancelledSet.delete(finalMsg.assignmentId);
            if (cancelledSet.size === 0) cancelledWaitingAssignmentsBySender.delete(finalMsg.senderSessionId);
          }
        }
        return {
          ok: true as const,
          deduplicated,
          message: reservedMsg.id === finalMsg.id ? finalMsg : reservedMsg,
          effectiveMessage: finalMsg,
          dispatchMode: dispatchResult.mode,
          ...(dispatchResult.steerFallbackReason ? { steerFallbackReason: dispatchResult.steerFallbackReason } : {}),
        };
      }

      const outcomeCode =
        'code' in dispatchResult.dispatchOutcome
          ? dispatchResult.dispatchOutcome.code
          : dispatchResult.dispatchOutcome.reason;
      const isUncertain =
        dispatchResult.steerFallbackReason === 'STEER_UNCERTAIN'
        || outcomeCode === 'DELIVERY_UNKNOWN';
      const finalized = await deps.store.finalizeDelivery({
        id: targetMsg.id,
        nextStatus: isUncertain ? 'uncertain' : 'rejected',
        errorCode: outcomeCode,
        errorMessage: dispatchResult.dispatchOutcome.message,
        now: now(),
      });
      const finalMsg = finalized.ok && finalized.message ? finalized.message : targetMsg;
      return {
        ok: false as const,
        deduplicated,
        errorCode: isUncertain ? 'DELIVERY_UNKNOWN' : outcomeCode,
        message: dispatchResult.dispatchOutcome.message,
        record: finalMsg,
        effectiveMessage: finalMsg,
        existingMessage: reservedMsg,
      };
    };

    if (reserved.deduplicated) {
      const nonSuccess = terminalNonSuccessResult(effectiveMsg, true);
      if (nonSuccess) return nonSuccess;
      if (effectiveMsg.deliveryStatus !== 'pending' && effectiveMsg.deliveryStatus !== 'queued') {
        return {
          ok: true as const,
          deduplicated: true,
          message: reservedMsg,
          effectiveMessage: effectiveMsg,
        };
      }
      const existingFlight = inFlightPeerSendPromises.get(effectiveMsg.id);
      if (existingFlight) {
        const settled = await existingFlight;
        return { ...settled, deduplicated: true };
      }
      if (pendingDeliveryConfirmations.has(effectiveMsg.id)) {
        const acceptedEffective: OrcaTeamMessageRecord = { ...effectiveMsg, deliveryStatus: 'accepted' };
        return {
          ok: true as const,
          deduplicated: true,
          message: reservedMsg.id === effectiveMsg.id ? acceptedEffective : reservedMsg,
          effectiveMessage: acceptedEffective,
        };
      }
      const recoveryFlight = (async (): Promise<Awaited<ReturnType<OrcaPeerCollabHub['sendPeerMessage']>>> => {
        let coordinatorChecked = false;
        let coordinatorInQueue = false;
        let coordinatorRetryable = false;
        let coordinatorMergedIntoId: string | undefined;
        let coordinatorUncertain = false;
        let coordinatorRemoved = false;
        const coordinator = deps.getCoordinator();
        if (coordinator) {
          coordinatorChecked = true;
          if (deps.awaitQueuePersistence) {
            await deps.awaitQueuePersistence(effectiveMsg.recipientSessionId).catch(() => undefined);
          }
          try {
            await coordinator.ensureQueueRestored(effectiveMsg.recipientSessionId);
          } catch {
            return {
              ok: false as const,
              deduplicated: true,
              errorCode: 'STORAGE_UNAVAILABLE',
              message: 'Recipient queue could not be restored to reconcile pending peer message',
              record: effectiveMsg,
              effectiveMessage: effectiveMsg,
              existingMessage: reservedMsg,
            };
          }
          if (
            !coordinator.hasUncertainPeerDeliveryItem(effectiveMsg.recipientSessionId, effectiveMsg.id)
            && !coordinator.hasUncertainPeerDeliveryRecovery(effectiveMsg.recipientSessionId, effectiveMsg.id)
            && coordinator.getInFlightPeerDeliveryClientIds(effectiveMsg.recipientSessionId).includes(effectiveMsg.id)
          ) {
            if (effectiveMsg.deliveryStatus === 'queued') {
              return {
                ok: true as const,
                deduplicated: true,
                message: reservedMsg,
                effectiveMessage: effectiveMsg,
              };
            }
            return {
              ok: false as const,
              deduplicated: true,
              errorCode: 'DELIVERY_IN_PROGRESS',
              message: 'Peer message delivery is already in progress',
              record: effectiveMsg,
              effectiveMessage: effectiveMsg,
              existingMessage: reservedMsg,
            };
          }
          const snapshot = coordinator.getQueueControlSnapshot(effectiveMsg.recipientSessionId);
          const queuedItem = snapshot.pendingQueue.find(
            (item) =>
              peerMessageIdOf(item) === effectiveMsg.id
              || item.mergedDeliveryClientIds?.includes(effectiveMsg.id),
          );
          if (queuedItem) {
            if (isUncertainPeerDeliveryItem(queuedItem)) {
              coordinatorUncertain = true;
            } else {
              coordinatorInQueue = true;
              const survivorId = peerMessageIdOf(queuedItem);
              if (survivorId !== effectiveMsg.id && queuedItem.mergedDeliveryClientIds?.includes(effectiveMsg.id)) {
                coordinatorMergedIntoId = survivorId;
              }
            }
          }
          if (!coordinatorMergedIntoId) {
            const liveSurvivorId = coordinator.getMergedPeerSurvivorClientId(effectiveMsg.recipientSessionId, effectiveMsg.id);
            if (liveSurvivorId && liveSurvivorId !== effectiveMsg.id) {
              coordinatorMergedIntoId = liveSurvivorId;
              coordinatorInQueue = true;
            }
          }
          if (coordinator.hasUncertainPeerDeliveryItem(effectiveMsg.recipientSessionId, effectiveMsg.id)) {
            coordinatorUncertain = true;
          }
          if (coordinator.hasUncertainPeerDeliveryRecovery(effectiveMsg.recipientSessionId, effectiveMsg.id)) {
            coordinatorUncertain = true;
          } else {
            const retryableSurvivorId = coordinator.getRetryablePeerDeliverySurvivorId(
              effectiveMsg.recipientSessionId,
              effectiveMsg.id,
            );
            if (retryableSurvivorId) {
              coordinatorRetryable = true;
              if (retryableSurvivorId !== effectiveMsg.id && !coordinatorMergedIntoId) {
                coordinatorMergedIntoId = retryableSurvivorId;
              }
            }
          }
          const receipt = await coordinator.checkPeerDeliveryReceipt(effectiveMsg.recipientSessionId, effectiveMsg.id);
          if (receipt === 'read-error') {
            return {
              ok: false as const,
              deduplicated: true,
              errorCode: 'STORAGE_UNAVAILABLE',
              message: 'Peer delivery receipt check unavailable while reconciling pending message',
              record: effectiveMsg,
              effectiveMessage: effectiveMsg,
              existingMessage: reservedMsg,
            };
          }
          if (receipt === 'uncertain') {
            coordinatorUncertain = true;
          } else if (receipt === 'merged') {
            coordinatorInQueue = true;
            if (!coordinatorMergedIntoId) {
              const liveSurvivorId = coordinator.getMergedPeerSurvivorClientId(effectiveMsg.recipientSessionId, effectiveMsg.id);
              if (liveSurvivorId && liveSurvivorId !== effectiveMsg.id) {
                coordinatorMergedIntoId = liveSurvivorId;
              }
            }
          } else if (receipt === 'removed') {
            coordinatorRemoved = true;
          }
        }

        let reconciled: Awaited<ReturnType<OrcaPeerCollabStore['reconcilePendingPeerMessage']>>;
        try {
          reconciled = await deps.store.reconcilePendingPeerMessage({
            messageId: effectiveMsg.id,
            ...(coordinatorChecked ? { coordinatorChecked: true } : {}),
            ...(coordinatorInQueue ? { coordinatorInQueue: true } : {}),
            ...(coordinatorRetryable ? { coordinatorRetryable: true } : {}),
            ...(coordinatorMergedIntoId ? { coordinatorMergedIntoId } : {}),
            ...(coordinatorUncertain ? { coordinatorUncertain: true } : {}),
            ...(coordinatorRemoved ? { coordinatorRemoved: true } : {}),
            now: now(),
          });
        } catch {
          return {
            ok: false as const,
            deduplicated: true,
            errorCode: 'STORAGE_UNAVAILABLE',
            message: 'Peer message storage unavailable while reconciling pending message',
            record: effectiveMsg,
            effectiveMessage: effectiveMsg,
            existingMessage: reservedMsg,
          };
        }
        if (!reconciled.ok || !reconciled.message) {
          return {
            ok: false as const,
            deduplicated: true,
            errorCode: reconciled.ok ? 'STORAGE_UNAVAILABLE' : reconciled.errorCode,
            message: reconciled.ok ? 'Pending peer message reconciliation unavailable' : reconciled.message,
            record: effectiveMsg,
            effectiveMessage: effectiveMsg,
            existingMessage: reservedMsg,
          };
        }
        const reconciledMsg = reconciled.message;
        if (reconciled.pendingResolution === 'voided') {
          discardFromCoordinator(reconciledMsg.recipientSessionId, reconciledMsg.id);
          await emitVoidNoticesOnce([reconciledMsg]);
          return (
            terminalNonSuccessResult(reconciledMsg, true)
            ?? {
              ok: false as const,
              deduplicated: true,
              errorCode: reconciledMsg.errorCode ?? 'LINK_DISCONNECTED',
              message: reconciledMsg.errorMessage ?? 'Peer link was disconnected',
              record: reconciledMsg,
              effectiveMessage: reconciledMsg,
              existingMessage: reservedMsg,
            }
          );
        }
        if (reconciled.pendingResolution === 'removed' || reconciled.pendingResolution === 'uncertain') {
          return (
            terminalNonSuccessResult(reconciledMsg, true)
            ?? {
              ok: false as const,
              deduplicated: true,
              errorCode: reconciledMsg.errorCode ?? 'DELIVERY_UNKNOWN',
              message: reconciledMsg.errorMessage ?? 'Original peer delivery did not succeed',
              record: reconciledMsg,
              effectiveMessage: reconciledMsg,
              existingMessage: reservedMsg,
            }
          );
        }
        if (reconciled.pendingResolution === 'already_settled') {
          const settledNonSuccess = terminalNonSuccessResult(reconciledMsg, true);
          if (settledNonSuccess) return settledNonSuccess;
          return {
            ok: true as const,
            deduplicated: true,
            message: reservedMsg.id === reconciledMsg.id ? reconciledMsg : reservedMsg,
            effectiveMessage: reconciledMsg,
          };
        }
        if (reconciled.pendingResolution === 'accepted') {
          if (reconciledMsg.messageKind === 'correction' && reconciledMsg.correctsMessageId) {
            await emitReviewNoticesWithRetry(reconciledMsg.teamId, { onlyCorrectionId: reconciledMsg.id });
          }
          return {
            ok: true as const,
            deduplicated: true,
            message: reservedMsg.id === reconciledMsg.id ? reconciledMsg : reservedMsg,
            effectiveMessage: reconciledMsg,
          };
        }
        if (reconciled.pendingResolution === 'queued') {
          if (reconciledMsg.messageKind === 'correction' && reconciledMsg.correctsMessageId) {
            await emitReviewNoticesWithRetry(reconciledMsg.teamId, { onlyCorrectionId: reconciledMsg.id });
          }
          return {
            ok: true as const,
            deduplicated: true,
            message: reservedMsg.id === reconciledMsg.id ? reconciledMsg : reservedMsg,
            effectiveMessage: reconciledMsg,
            dispatchMode: 'queued' as const,
          };
        }
        return dispatchAndFinalizePeerMessage(reconciledMsg, true);
      })();
      inFlightPeerSendPromises.set(effectiveMsg.id, recoveryFlight);
      try {
        return await recoveryFlight;
      } finally {
        if (inFlightPeerSendPromises.get(effectiveMsg.id) === recoveryFlight) {
          inFlightPeerSendPromises.delete(effectiveMsg.id);
        }
      }
    }

    const firstFlight = dispatchAndFinalizePeerMessage(reservedMsg, false);
    inFlightPeerSendPromises.set(reservedMsg.id, firstFlight);
    try {
      return await firstFlight;
    } finally {
      if (inFlightPeerSendPromises.get(reservedMsg.id) === firstFlight) {
        inFlightPeerSendPromises.delete(reservedMsg.id);
      }
    }
  }

  async function recordLeadReportAdoption(params: {
    teamId: string;
    reporterSessionId: string;
    leadSessionId: string;
    reportId: string;
    adoptedMessageIds: string[];
    correctsMessageId?: string;
    summary?: string;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    try {
      await reconcileMissedDisableOnTakeover({ teamId: params.teamId, strict: true });
    } catch {
      return {
        ok: false as const,
        errorCode: 'DISABLE_CLEANUP_PENDING',
        message: 'Pending peer collaboration disable cleanup could not be completed; retry later',
      };
    }
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    const res = await deps.store.recordLeadReportAdoption({
      teamId: params.teamId,
      reporterSessionId: params.reporterSessionId,
      leadSessionId: params.leadSessionId,
      reportId: params.reportId,
      adoptedMessageIds: params.adoptedMessageIds,
      ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
      ...(params.summary !== undefined ? { summary: params.summary } : {}),
      now: now(),
    });
    if (!res.ok) {
      return {
        ok: false as const,
        errorCode: res.errorCode,
        message: res.message,
        ...(res.existingMessage ? { existingMessage: res.existingMessage } : {}),
      };
    }
    if (!res.deduplicated && res.message) {
      await emitReviewNoticesWithRetry(params.teamId, { onlyReportId: res.message.id });
    }
    return {
      ok: true as const,
      deduplicated: Boolean(res.deduplicated),
      message: res.message!,
    };
  }

  async function getLeadReportAdoption(params: { teamId: string; reportId: string; reporterSessionId?: string }) {
    if (!checkEnabled()) {
      return {
        ok: false,
        errorCode: 'PEER_COLLAB_DISABLED',
        report: null,
        adoptedMessages: [],
        correctionsByAdoptedId: {},
      };
    }
    const res = await deps.store.getLeadReportByReportId(params);
    return { ok: true, ...res };
  }

  async function getPeerQueueStatus(params: { callerSessionId: string; targetSessionId: string }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    const [callerCtx, targetCtx] = await Promise.all([
      deps.resolveTeamContext(params.callerSessionId),
      deps.resolveTeamContext(params.targetSessionId),
    ]);
    if (!callerCtx || !targetCtx || callerCtx.teamId !== targetCtx.teamId || targetCtx.role !== 'worker') {
      return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message: 'Caller cannot inspect target worker queue status' };
    }
    if (callerCtx.teamStatus && callerCtx.teamStatus !== 'active') {
      return { ok: false as const, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
    }
    if (
      (callerCtx.role === 'worker' && !isWorkerActiveStatus(callerCtx.workerStatus, callerCtx.archived))
      || !isWorkerActiveStatus(targetCtx.workerStatus, targetCtx.archived)
    ) {
      return { ok: false as const, errorCode: 'MEMBER_INACTIVE', message: 'Caller or target worker is inactive' };
    }
    if (callerCtx.role === 'worker' && params.callerSessionId !== params.targetSessionId) {
      const link = await deps.store.getLink({
        teamId: callerCtx.teamId,
        memberASessionId: params.callerSessionId,
        memberBSessionId: params.targetSessionId,
      });
      if (!link || link.status !== 'active') {
        return { ok: false as const, errorCode: 'LINK_NOT_ACTIVE', message: 'Active peer link required to inspect queue status' };
      }
    }

    const coordinator = deps.getCoordinator();
    if (!coordinator) {
      return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'Input coordinator is unavailable' };
    }
    if (!coordinator.isQueueRestored(params.targetSessionId)) {
      return { ok: false as const, errorCode: 'QUEUE_NOT_RESTORED', message: 'Recipient queue is not restored yet' };
    }
    const snapshot = coordinator.getQueueControlSnapshot(params.targetSessionId);
    const inspection = coordinator.getQueueInspection(params.targetSessionId);
    const consumingIds = new Set(inspection.filter((e) => e.consuming).map((e) => e.queuedMessageId));
    const peerItems = snapshot.pendingQueue.filter(isOrcaPeerDeliveryItem);
    const regularPeerIds = peerItems.filter((item) => !isUncertainPeerDeliveryItem(item)).map(peerMessageIdOf);
    const uncertainPeerIds = peerItems.filter(isUncertainPeerDeliveryItem).map(peerMessageIdOf);

    const inspectedMap = new Map<
      string,
      { state: 'actionable' | 'voided' | 'settled' | 'uncertain' | 'missing'; message: OrcaTeamMessageRecord | null }
    >();
    if (regularPeerIds.length > 0 || uncertainPeerIds.length > 0) {
      try {
        if (regularPeerIds.length > 0) {
          const inspected = await deps.store.inspectPeerQueueItems({
            messageIds: regularPeerIds,
            voidStale: false,
            now: now(),
          });
          for (const entry of inspected) {
            inspectedMap.set(entry.id, { state: entry.state, message: entry.message });
          }
        }
        if (uncertainPeerIds.length > 0) {
          const uncertainInspected = await deps.store.inspectPeerQueueItems({
            messageIds: uncertainPeerIds,
            voidStale: false,
            now: now(),
          });
          for (const entry of uncertainInspected) {
            inspectedMap.set(entry.id, {
              state: entry.state === 'missing' ? 'uncertain' : entry.state === 'voided' ? 'uncertain' : entry.state,
              message: entry.message,
            });
          }
        }
      } catch {
        return {
          ok: false as const,
          errorCode: 'STORAGE_UNAVAILABLE',
          message: 'Peer message storage temporarily unavailable; queued items preserved',
        };
      }
    }

    let totalQueuedCount = 0;
    let ownQueuedCount = 0;
    const ownMessages: OrcaPeerOwnQueuedMessageView[] = [];
    for (const item of snapshot.pendingQueue) {
      const isPeer = isOrcaPeerDeliveryItem(item);
      const msgId = peerMessageIdOf(item);
      const inspected = isPeer ? inspectedMap.get(msgId) : undefined;
      if (isPeer && inspected && inspected.state !== 'actionable' && inspected.state !== 'uncertain') {
        continue;
      }
      totalQueuedCount += 1;
      const isOwn = isPeer && item.origin?.kind === 'orca' && item.origin.senderSessionId === params.callerSessionId;
      if (isOwn) {
        ownQueuedCount += 1;
        const consuming = consumingIds.has(item.clientId);
        const uncertain = isUncertainPeerDeliveryItem(item);
        const record = inspected?.message;
        const effectiveKind = record?.messageKind ?? item.orcaPeerDelivery?.messageKind;
        const isSpecial =
          effectiveKind === 'reply'
          || effectiveKind === 'correction'
          || Boolean(record?.replyToMessageIds?.length)
          || Boolean(record?.correctsMessageId)
          || Boolean(item.orcaPeerDelivery?.replyToMessageId)
          || Boolean(item.orcaPeerDelivery?.replyToMessageIds?.length)
          || Boolean(item.orcaPeerDelivery?.correctsMessageId);
        const assignmentId = record?.assignmentId ?? item.orcaPeerDelivery?.assignmentId ?? null;
        ownMessages.push({
          messageId: msgId,
          requestId: record?.requestId ?? '',
          position: totalQueuedCount,
          status: record?.deliveryStatus ?? (uncertain ? 'uncertain' : 'queued'),
          revision: record?.revision ?? item.orcaPeerDelivery?.teamMessageRevision ?? 1,
          assignmentId,
          body: record?.body ?? peerRawBodyOf(item),
          editable: !consuming && !uncertain && !item.held,
          cancellable: !consuming && !uncertain && !item.held,
          mergeable: !consuming && !uncertain && !item.held && !isSpecial,
          consuming,
          uncertain,
        });
      }
    }

    return {
      ok: true as const,
      targetSessionId: params.targetSessionId,
      totalQueuedCount,
      ownQueuedCount,
      otherQueuedCount: totalQueuedCount - ownQueuedCount,
      ownMessages,
    };
  }

  async function editPeerQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    messageId: string;
    body: string;
    expectedRevision?: number;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    await flushPendingDeliveryConfirmations();
    const callerCtx = await deps.resolveTeamContext(params.callerSessionId);
    const targetCtx = await deps.resolveTeamContext(params.targetSessionId);
    if (!callerCtx || !targetCtx || callerCtx.teamId !== targetCtx.teamId) {
      return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message: 'Caller is not in target team' };
    }
    if (callerCtx.teamStatus && callerCtx.teamStatus !== 'active') {
      return { ok: false as const, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
    }
    if (
      (callerCtx.role === 'worker' && !isWorkerActiveStatus(callerCtx.workerStatus, callerCtx.archived))
      || (targetCtx.role === 'worker' && !isWorkerActiveStatus(targetCtx.workerStatus, targetCtx.archived))
    ) {
      return { ok: false as const, errorCode: 'MEMBER_INACTIVE', message: 'Caller or target worker is inactive' };
    }
    const coordinator = deps.getCoordinator();
    if (!coordinator) {
      return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'Input coordinator is unavailable' };
    }
    await coordinator.ensureQueueRestored(params.targetSessionId).catch(() => undefined);
    const editLockId = `peer_edit_${randomUUID().replace(/-/g, '')}`;
    try {
      coordinator.setEditLock(params.targetSessionId, params.messageId, true, { editLockId });
    } catch {
      const existing = await deps.store.getMessageById({
        teamId: callerCtx.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        callerRole: callerCtx.role,
      });
      const rec = existing.ok ? (existing.message ?? undefined) : undefined;
      const code =
        rec?.deliveryStatus === 'accepted' || rec?.deliveryStatus === 'delivered'
          ? 'ALREADY_DELIVERED'
          : rec?.deliveryStatus === 'uncertain'
            ? 'UNCERTAIN_LOCKED'
            : 'NOT_QUEUED';
      return { ok: false as const, errorCode: code, message: 'Queued peer message is no longer editable', ...(rec ? { record: rec } : {}) };
    }
    try {
      const res = await deps.store.editMessage({
        teamId: callerCtx.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        body: params.body,
        ...(params.expectedRevision !== undefined ? { expectedRevision: params.expectedRevision } : {}),
        now: now(),
      });
      if (!res.ok) {
        return {
          ok: false as const,
          errorCode: res.errorCode,
          message: res.message,
          ...(res.record ? { record: res.record } : {}),
        };
      }
      const updated = res.message!;
      coordinator.updatePeerQueuedMessageText(params.targetSessionId, params.messageId, updated.body, updated.revision);
      await coordinator.awaitLatestSnapshotPersistence(params.targetSessionId);
      await deps.awaitQueuePersistence?.(params.targetSessionId);
      return { ok: true as const, message: updated };
    } finally {
      try {
        coordinator.setEditLock(params.targetSessionId, params.messageId, false, { editLockId });
      } catch {}
    }
  }

  async function cancelPeerQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    messageId: string;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    await flushPendingDeliveryConfirmations();
    const callerCtx = await deps.resolveTeamContext(params.callerSessionId);
    const targetCtx = await deps.resolveTeamContext(params.targetSessionId);
    if (!callerCtx || !targetCtx || callerCtx.teamId !== targetCtx.teamId) {
      return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message: 'Caller is not in target team' };
    }
    if (callerCtx.teamStatus && callerCtx.teamStatus !== 'active') {
      return { ok: false as const, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
    }
    if (
      (callerCtx.role === 'worker' && !isWorkerActiveStatus(callerCtx.workerStatus, callerCtx.archived))
      || (targetCtx.role === 'worker' && !isWorkerActiveStatus(targetCtx.workerStatus, targetCtx.archived))
    ) {
      return { ok: false as const, errorCode: 'MEMBER_INACTIVE', message: 'Caller or target worker is inactive' };
    }
    const coordinator = deps.getCoordinator();
    if (!coordinator) {
      return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'Input coordinator is unavailable' };
    }
    await coordinator.ensureQueueRestored(params.targetSessionId).catch(() => undefined);
    const editLockId = `peer_cancel_${randomUUID().replace(/-/g, '')}`;
    try {
      coordinator.setEditLock(params.targetSessionId, params.messageId, true, { editLockId });
    } catch {
      const existing = await deps.store.getMessageById({
        teamId: callerCtx.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        callerRole: callerCtx.role,
      });
      const rec = existing.ok ? (existing.message ?? undefined) : undefined;
      const code =
        rec?.deliveryStatus === 'accepted' || rec?.deliveryStatus === 'delivered'
          ? 'ALREADY_DELIVERED'
          : rec?.deliveryStatus === 'uncertain'
            ? 'UNCERTAIN_LOCKED'
            : 'NOT_QUEUED';
      return { ok: false as const, errorCode: code, message: 'Queued peer message is no longer cancellable', ...(rec ? { record: rec } : {}) };
    }
    try {
      const res = await deps.store.cancelMessage({
        teamId: callerCtx.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        now: now(),
      });
      if (!res.ok) {
        return {
          ok: false as const,
          errorCode: res.errorCode,
          message: res.message,
          ...(res.record ? { record: res.record } : {}),
        };
      }
      coordinator.remove(params.targetSessionId, params.messageId);
      await coordinator.awaitLatestSnapshotPersistence(params.targetSessionId);
      await deps.awaitQueuePersistence?.(params.targetSessionId);
      const cancelledMsg = res.message!;
      if (
        cancelledMsg.expectsReply
        && cancelledMsg.assignmentId
        && cancelledMsg.senderSessionId === params.callerSessionId
      ) {
        let cancelledSet = cancelledWaitingAssignmentsBySender.get(params.callerSessionId);
        if (!cancelledSet) {
          cancelledSet = new Set();
          cancelledWaitingAssignmentsBySender.set(params.callerSessionId, cancelledSet);
        }
        cancelledSet.add(cancelledMsg.assignmentId);
      }
      return { ok: true as const, message: cancelledMsg };
    } finally {
      try {
        coordinator.setEditLock(params.targetSessionId, params.messageId, false, { editLockId });
      } catch {}
    }
  }

  async function mergePeerQueuedMessages(params: {
    callerSessionId: string;
    targetSessionId: string;
    messageIds: string[];
    mergedBody: string;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    await flushPendingDeliveryConfirmations();
    const callerCtx = await deps.resolveTeamContext(params.callerSessionId);
    const targetCtx = await deps.resolveTeamContext(params.targetSessionId);
    if (!callerCtx || !targetCtx || callerCtx.teamId !== targetCtx.teamId) {
      return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message: 'Caller is not in target team' };
    }
    if (callerCtx.teamStatus && callerCtx.teamStatus !== 'active') {
      return { ok: false as const, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
    }
    if (
      (callerCtx.role === 'worker' && !isWorkerActiveStatus(callerCtx.workerStatus, callerCtx.archived))
      || (targetCtx.role === 'worker' && !isWorkerActiveStatus(targetCtx.workerStatus, targetCtx.archived))
    ) {
      return { ok: false as const, errorCode: 'MEMBER_INACTIVE', message: 'Caller or target worker is inactive' };
    }
    const link = await deps.store.getLink({
      teamId: callerCtx.teamId,
      memberASessionId: params.callerSessionId,
      memberBSessionId: params.targetSessionId,
    });
    if (!link || link.status !== 'active') {
      return { ok: false as const, errorCode: 'LINK_DISCONNECTED', message: 'Peer link is not active' };
    }
    const coordinator = deps.getCoordinator();
    if (!coordinator) {
      return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'Input coordinator is unavailable' };
    }
    await coordinator.ensureQueueRestored(params.targetSessionId).catch(() => undefined);
    const lockId = `peer_merge_${randomUUID().replace(/-/g, '')}`;
    const merged = coordinator.mergePeerQueuedMessages(params.targetSessionId, {
      callerSessionId: params.callerSessionId,
      clientIds: params.messageIds,
      message: params.mergedBody,
      expectedLinkEpoch: link.linkEpoch,
      lockSurvivorEditLockId: lockId,
    });
    if (!merged.ok) {
      return { ok: false as const, errorCode: merged.reason, message: `Peer merge rejected: ${merged.reason}` };
    }
    try {
      await coordinator.awaitLatestSnapshotPersistence(params.targetSessionId);
      await deps.awaitQueuePersistence?.(params.targetSessionId);
    } catch {
      merged.rollback?.();
      return {
        ok: false as const,
        errorCode: 'SNAPSHOT_PERSIST_FAILED',
        message: 'Failed to persist merged queue snapshot; original queued messages preserved',
      };
    }

    let dbMerged: Awaited<ReturnType<OrcaPeerCollabStore['mergeMessages']>>;
    try {
      dbMerged = await deps.store.mergeMessages({
        teamId: callerCtx.teamId,
        survivorMessageId: merged.survivorClientId,
        absorbedMessageIds: merged.mergedClientIds,
        callerSessionId: params.callerSessionId,
        mergedBody: params.mergedBody,
        now: now(),
      });
    } catch {
      try {
        coordinator.setEditLock(params.targetSessionId, merged.survivorClientId, false, { editLockId: lockId });
      } catch {}
      return {
        ok: false as const,
        errorCode: 'MERGE_PERSIST_FAILED',
        message: 'Failed to record merge destination in message center',
      };
    }
    if (!dbMerged.ok) {
      try {
        coordinator.setEditLock(params.targetSessionId, merged.survivorClientId, false, { editLockId: lockId });
      } catch {}
      return {
        ok: false as const,
        errorCode: dbMerged.errorCode,
        message: dbMerged.message,
      };
    }
    coordinator.updatePeerQueuedMessageText(
      params.targetSessionId,
      dbMerged.survivor!.id,
      dbMerged.survivor!.body,
      dbMerged.survivor!.revision,
    );
    await deps.awaitQueuePersistence?.(params.targetSessionId).catch(() => undefined);
    try {
      coordinator.setEditLock(params.targetSessionId, merged.survivorClientId, false, { editLockId: lockId });
    } catch {}
    return {
      ok: true as const,
      survivor: dbMerged.survivor!,
      absorbed: dbMerged.absorbed ?? [],
    };
  }

  async function verifyRestoredPeerQueueItems(
    _sessionId: string,
    items: readonly AgentInputQueuedMessage[],
  ) {
    const verdicts = new Map<
      string,
      { action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'keep'; uncertain?: true }
    >();
    const peerItems = items.filter(isOrcaPeerDeliveryItem);
    if (peerItems.length === 0) return verdicts;
    const settingsState = readDisableEpochState();
    if (!settingsState.ok) {
      for (const item of peerItems) {
        if (isUncertainPeerDeliveryItem(item)) {
          verdicts.set(item.clientId, { action: 'keep', uncertain: true });
        } else {
          verdicts.set(item.clientId, { action: 'keep' });
        }
      }
      return verdicts;
    }
    if (settingsState.envMode === 'on') {
      try {
        await reconcileMissedDisableOnTakeover({ strict: true });
      } catch {
        for (const item of peerItems) {
          if (isUncertainPeerDeliveryItem(item)) {
            verdicts.set(item.clientId, { action: 'keep', uncertain: true });
          } else {
            verdicts.set(item.clientId, { action: 'keep' });
          }
        }
        return verdicts;
      }
    }
    if (!checkEnabled()) {
      for (const item of peerItems) {
        if (isUncertainPeerDeliveryItem(item)) {
          verdicts.set(item.clientId, { action: 'keep', uncertain: true });
        } else {
          verdicts.set(item.clientId, { action: 'discard', reason: 'PEER_COLLAB_DISABLED' });
        }
      }
      return verdicts;
    }

    const regularItems: AgentInputQueuedMessage[] = [];
    for (const item of peerItems) {
      if (isUncertainPeerDeliveryItem(item)) {
        verdicts.set(item.clientId, { action: 'keep', uncertain: true });
      } else {
        regularItems.push(item);
      }
    }
    if (regularItems.length === 0) return verdicts;

    try {
      await flushPendingDeliveryConfirmations();
      for (const item of regularItems) {
        if (item.orcaPeerDelivery?.reclaimedUnconsumedSteer) {
          await deps.store
            .reclaimUnconsumedSteer({ messageId: peerMessageIdOf(item), now: now() })
            .catch(() => undefined);
        }
        if (item.mergedDeliveryClientIds?.length && item.origin?.kind === 'orca' && item.origin.senderSessionId) {
          const senderCtx = await deps.resolveTeamContext(item.origin.senderSessionId);
          if (senderCtx) {
            await deps.store.mergeMessages({
              teamId: senderCtx.teamId,
              survivorMessageId: peerMessageIdOf(item),
              absorbedMessageIds: [...item.mergedDeliveryClientIds],
              callerSessionId: item.origin.senderSessionId,
              mergedBody: peerRawBodyOf(item),
              allowAlreadyMerged: true,
              now: now(),
            });
          }
        }
      }
      const inspected = await deps.store.inspectPeerQueueItems({
        messageIds: regularItems.map(peerMessageIdOf),
        voidStale: true,
        now: now(),
      });
      const byId = new Map(inspected.map((entry) => [entry.id, entry]));
      const voidedToNotify: OrcaTeamMessageRecord[] = [];
      for (const item of regularItems) {
        const entry = byId.get(peerMessageIdOf(item));
        if (!entry) {
          verdicts.set(item.clientId, { action: 'discard', reason: 'NOT_FOUND' });
          continue;
        }
        if (entry.state === 'actionable') {
          verdicts.set(item.clientId, {
            action: 'allow',
            ...(entry.message ? { updatedText: entry.message.body } : {}),
          });
        } else if (entry.state === 'uncertain') {
          verdicts.set(item.clientId, { action: 'keep', uncertain: true });
        } else if (entry.state === 'voided') {
          if (entry.message) voidedToNotify.push(entry.message);
          verdicts.set(item.clientId, { action: 'discard', reason: 'LINK_DISCONNECTED' });
        } else {
          verdicts.set(item.clientId, { action: 'discard', reason: 'ALREADY_SETTLED' });
        }
      }
      await emitVoidNoticesOnce(voidedToNotify);
      return verdicts;
    } catch {
      for (const item of regularItems) {
        verdicts.set(item.clientId, { action: 'keep' });
      }
      return verdicts;
    }
  }

  async function validatePeerDequeue(
    _sessionId: string,
    item: AgentInputQueuedMessage,
    _mode: 'turn' | 'steer',
  ): Promise<{ action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string }> {
    if (!isOrcaPeerDeliveryItem(item)) return { action: 'allow' };
    const settingsState = readDisableEpochState();
    if (!settingsState.ok) {
      return { action: 'defer', reason: 'SETTINGS_UNAVAILABLE' };
    }
    if (settingsState.envMode === 'on') {
      try {
        await reconcileMissedDisableOnTakeover({ strict: true });
      } catch {
        return { action: 'defer', reason: 'DISABLE_CLEANUP_PENDING' };
      }
    }
    if (!checkEnabled()) {
      return { action: 'discard', reason: 'PEER_COLLAB_DISABLED' };
    }
    const messageId = peerMessageIdOf(item);
    try {
      await flushPendingDeliveryConfirmations();
      const hasMerged = Boolean(item.mergedDeliveryClientIds?.length);
      const res = await deps.store.claimForDequeue({
        messageId,
        ...(hasMerged ? { mergedMessageIds: [...item.mergedDeliveryClientIds!], mergedBody: peerRawBodyOf(item) } : {}),
        ...(item.orcaPeerDelivery?.linkEpoch !== undefined ? { expectedLinkEpoch: item.orcaPeerDelivery.linkEpoch } : {}),
        ...(item.orcaPeerDelivery?.reclaimedUnconsumedSteer ? { allowReclaimedSteer: true } : {}),
        markAccepted: false,
        now: now(),
      });
      if (res.ok) {
        return {
          action: 'allow',
          ...(res.message ? { updatedText: res.message.body } : {}),
        };
      }
      if (res.record && res.record.deliveryStatus === 'voided_disconnected') {
        await emitVoidNoticesOnce([res.record]).catch(() => undefined);
      }
      return { action: 'discard', reason: res.errorCode };
    } catch {
      return { action: 'defer', reason: 'STORAGE_UNAVAILABLE' };
    }
  }

  async function handleWorkerArchivedOrRemoved(params: {
    teamId?: string;
    workerSessionId: string;
    reasonCode?: string;
    reasonMessage?: string;
  }) {
    if (!checkEnabled()) return { voidedMessages: [] };
    await flushPendingDeliveryConfirmations();
    const teamId = params.teamId ?? (await deps.resolveTeamContext(params.workerSessionId))?.teamId;
    if (!teamId) return { voidedMessages: [] };
    const roster = await deps.resolveTeamById(teamId).catch(() => null);
    const affectedSessions = new Set<string>([params.workerSessionId]);
    if (roster) {
      for (const worker of roster.workers) affectedSessions.add(worker.sessionId);
    }
    const evidence = await collectDisconnectQueueEvidence(affectedSessions);
    const voidedMessages = await deps.store.voidPendingForMember({
      teamId,
      memberSessionId: params.workerSessionId,
      reasonCode: params.reasonCode ?? 'MEMBER_ARCHIVED',
      reasonMessage: params.reasonMessage ?? 'Peer worker was archived or removed',
      ...(evidence.excludeMessageIds.length > 0 ? { excludeMessageIds: evidence.excludeMessageIds } : {}),
      ...(evidence.confirmedQueuedMessageIds.length > 0
        ? { confirmedQueuedMessageIds: evidence.confirmedQueuedMessageIds }
        : {}),
      now: now(),
    });
    for (const msg of voidedMessages) {
      discardFromCoordinator(msg.recipientSessionId, msg.id);
    }
    await emitVoidNoticesOnce(voidedMessages);
    await flushPendingRemovedNotices({ teamId }).catch(() => undefined);
    if (deps.dispatchHostNotice) {
      const graphData = await deps.store.listTeamPeerGraph({ teamId, mode: 'wait' }).catch(() => null);
      if (graphData) {
        const graph = analyzeTeamPeerGraph(
          graphData.links,
          graphData.messages,
          graphData.closedByNoticeQuestionIds,
          graphData.uncertainByNoticeQuestionIds,
        );
        for (const msg of graphData.messages) {
          if (
            msg.channelKind !== 'peer'
            || !msg.expectsReply
            || msg.recipientSessionId !== params.workerSessionId
            || (msg.deliveryStatus !== 'accepted' && msg.deliveryStatus !== 'delivered')
          ) {
            continue;
          }
          if (graph.classifyOutgoingWait(msg) !== 'awaiting_reply') continue;
          const rawContent =
            `Peer worker ${params.workerSessionId} was archived before replying to ${msg.id}.`;
          const agentText =
            `[Orca Host Notice (kind: peer_archived_unanswered, message_id: ${msg.id}, recipient: ${params.workerSessionId}` +
            `${msg.assignmentId ? `, assignment_id: ${msg.assignmentId}` : ''})]\n${rawContent}`;
          await deliverHostNoticeOnce({
            targetSessionId: msg.senderSessionId,
            clientId: `orca-peer-archived:${msg.id}`,
            rawContent,
            agentText,
            senderLabel: 'Orca Host',
            context: `peer_archived_unanswered/${msg.id}`,
          }).catch(() => undefined);
        }
      }
    }
    return { voidedMessages };
  }

  async function listPendingReportReviews(params: {
    teamId: string;
    reportId?: string;
  }): Promise<{ ok: boolean; errorCode?: string; reviews: OrcaPeerPendingReportReview[] }> {
    if (!checkEnabled()) {
      return { ok: false, errorCode: 'PEER_COLLAB_DISABLED', reviews: [] };
    }
    const graphData = await deps.store.listTeamPeerGraph({ teamId: params.teamId, mode: 'review' });
    const graph = analyzeTeamPeerGraph(graphData.links, graphData.messages);
    const rawReviews = graph.computePendingReportReviews(params.reportId);
    const enrichedReviews = await Promise.all(
      rawReviews.map(async (review) => {
        const receiptsByCorrectionId: Record<
          string,
          { lead: OrcaReviewNoticeRecipientReceipt; reporter: OrcaReviewNoticeRecipientReceipt }
        > = {};
        await Promise.all(
          review.pendingCorrections.map(async (corr) => {
            const reviewKey = `${review.report.id}:${corr.id}`;
            const storedPair = review.report.references?.reviewNotices?.[corr.id];
            const [lead, reporter] = await Promise.all([
              inspectReviewNoticeRecipientReceipt({
                recipient: 'lead',
                targetSessionId: review.report.recipientSessionId,
                clientId: `orca-peer-review:${reviewKey}:lead`,
                stored: storedPair?.lead,
              }),
              inspectReviewNoticeRecipientReceipt({
                recipient: 'reporter',
                targetSessionId: review.report.senderSessionId,
                clientId: `orca-peer-review:${reviewKey}:reporter`,
                stored: storedPair?.reporter,
              }),
            ]);
            receiptsByCorrectionId[corr.id] = { lead, reporter };
          }),
        );
        return {
          ...review,
          receiptsByCorrectionId,
        };
      }),
    );
    return {
      ok: true,
      reviews: enrichedReviews,
    };
  }

  async function flushPendingReviewNotices(params?: {
    teamId?: string;
  }): Promise<{ notifiedReviewKeys: string[]; receipts: OrcaPendingReviewNoticeResult[] }> {
    if (!checkEnabled() || !deps.dispatchHostNotice) {
      return { notifiedReviewKeys: [], receipts: [] };
    }
    await flushPendingDeliveryConfirmations();
    const teamIds = params?.teamId
      ? [params.teamId]
      : await deps.store.listActivePeerCollabTeams();
    const notifiedReviewKeys: string[] = [];
    const receipts: OrcaPendingReviewNoticeResult[] = [];
    for (const teamId of teamIds) {
      const outcome = await emitPendingReviewNoticesForTeam(teamId).catch(() => ({
        notifiedKeys: [] as string[],
        receipts: [] as OrcaPendingReviewNoticeResult[],
      }));
      notifiedReviewKeys.push(...outcome.notifiedKeys);
      receipts.push(...outcome.receipts);
    }
    return { notifiedReviewKeys, receipts };
  }

  async function emitMutualWaitNotices(
    roster: OrcaPeerTeamRoster,
    cycles: Array<{ members: string[]; questions: OrcaTeamMessageRecord[] }>,
  ): Promise<string[]> {
    if (!deps.dispatchHostNotice || cycles.length === 0) return [];
    const notifiedKeys: string[] = [];
    for (const cycle of cycles) {
      const qIds = cycle.questions.map((q) => q.id).sort();
      const cycleKey = qIds.join(',');
      const rawContent =
        `Mutual wait detected with no runnable follow-up between ${cycle.members.join(' <-> ')} on messages [${cycleKey}].`;
      const leadAgentText =
        `[Orca Host Notice (kind: peer_mutual_wait, message_ids: ${cycleKey}, members: ${cycle.members.join(',')})]\n${rawContent}`;
      const leadRes = await deliverHostNoticeOnce({
        targetSessionId: roster.leadSessionId,
        clientId: `orca-peer-mutual:${cycleKey}:lead`,
        rawContent,
        agentText: leadAgentText,
        senderLabel: 'Orca Host',
        context: `peer_mutual_wait/${cycleKey}/lead`,
      });
      let anyDelivered = leadRes.ok;
      for (const memberSid of cycle.members) {
        const memberAgentText =
          `[Orca Host Notice (kind: peer_mutual_wait, message_ids: ${cycleKey}, members: ${cycle.members.join(',')})]\n` +
          `${rawContent} Decide how to proceed or escalate to Lead.`;
        const memberRes = await deliverHostNoticeOnce({
          targetSessionId: memberSid,
          clientId: `orca-peer-mutual:${cycleKey}:${memberSid}`,
          rawContent,
          agentText: memberAgentText,
          senderLabel: 'Orca Host',
          context: `peer_mutual_wait/${cycleKey}/${memberSid}`,
        });
        if (memberRes.ok) anyDelivered = true;
      }
      if (anyDelivered) notifiedKeys.push(cycleKey);
    }
    return notifiedKeys;
  }

  async function resolveTurnLeadAssignments(params: {
    sessionId: string;
    deliveredTurn: ActiveTurnDeliveredSnapshot | null;
    teamId?: string;
    maxAttempts?: number;
  }): Promise<{
    provenanceComplete: boolean;
    lookupFailed: boolean;
    enteredLeadAssignmentIds: string[];
    resumedLeadAssignmentIds: string[];
    participatingLeadAssignmentIds: string[];
  }> {
    const snap = params.deliveredTurn;
    if (!snap || snap.inputs.length === 0) {
      return {
        provenanceComplete: Boolean(snap?.provenanceComplete),
        lookupFailed: false,
        enteredLeadAssignmentIds: [],
        resumedLeadAssignmentIds: [],
        participatingLeadAssignmentIds: [],
      };
    }
    const lookupIds: string[] = [];
    for (const entry of snap.inputs) {
      if (entry.sourceKind === 'orca-lead') continue;
      if (entry.sourceKind === 'orca-peer') {
        const msgId = entry.orcaPeer?.teamMessageId ?? entry.clientId;
        if (msgId) lookupIds.push(msgId);
        for (const alias of entry.mergedClientIds ?? []) {
          if (alias) lookupIds.push(alias);
        }
        for (const targetId of entry.orcaPeer?.replyToMessageIds ?? []) {
          if (targetId) lookupIds.push(targetId);
        }
        if (entry.orcaPeer?.replyToMessageId) {
          lookupIds.push(entry.orcaPeer.replyToMessageId);
        }
      } else {
        const { noticeIds } = extractDeliveredTurnNoticeQuestionIds(entry, ALL_WAIT_NOTICE_PREFIXES);
        if (noticeIds.length > 0) lookupIds.push(...noticeIds);
      }
    }

    const resumedLeadSet = new Set<string>();
    let lookupFailed = false;
    if (lookupIds.length > 0) {
      const maxAttempts = Math.max(1, params.maxAttempts ?? 1);
      let lookedUp: OrcaTeamMessageRecord[] | null = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const teamId = params.teamId ?? (await deps.resolveTeamContext(params.sessionId))?.teamId;
          if (!teamId) {
            lookupFailed = true;
            lookedUp = null;
            continue;
          }
          lookedUp = await deps.store.getMessagesByIds({ teamId, messageIds: lookupIds });
          lookupFailed = false;
          break;
        } catch {
          lookupFailed = true;
          lookedUp = null;
        }
      }
      if (!lookupFailed && lookedUp) {
        const byId = new Map(lookedUp.map((m) => [m.id, m]));
        const resolveCanon = (id: string): string => {
          let cur = id;
          const seen = new Set<string>();
          while (cur && !seen.has(cur)) {
            seen.add(cur);
            const rec = byId.get(cur);
            if (!rec?.mergedIntoMessageId) break;
            cur = rec.mergedIntoMessageId;
          }
          return cur;
        };
        for (const entry of snap.inputs) {
          if (entry.sourceKind === 'orca-lead') continue;
          if (entry.sourceKind === 'orca-peer') {
            const entryMsgIds = [
              entry.orcaPeer?.teamMessageId ?? entry.clientId,
              ...(entry.mergedClientIds ?? []),
            ].filter(Boolean);
            const replyTargets: string[] = [
              ...(entry.orcaPeer?.replyToMessageIds ?? []),
              ...(entry.orcaPeer?.replyToMessageId ? [entry.orcaPeer.replyToMessageId] : []),
            ];
            for (const rawEntryId of entryMsgIds) {
              const rec = byId.get(resolveCanon(rawEntryId)) ?? byId.get(rawEntryId);
              if (rec?.replyToMessageIds?.length) {
                replyTargets.push(...rec.replyToMessageIds);
              }
            }
            for (const rawTarget of replyTargets) {
              const q = byId.get(resolveCanon(rawTarget)) ?? byId.get(rawTarget);
              if (q && q.senderSessionId === params.sessionId && q.assignmentId) {
                resumedLeadSet.add(q.assignmentId);
              }
            }
          } else {
            const { noticeIds } = extractDeliveredTurnNoticeQuestionIds(entry, ALL_WAIT_NOTICE_PREFIXES);
            for (const rawTarget of noticeIds) {
              const q = byId.get(resolveCanon(rawTarget)) ?? byId.get(rawTarget);
              if (q && q.senderSessionId === params.sessionId && q.assignmentId) {
                resumedLeadSet.add(q.assignmentId);
              }
            }
          }
        }
      }
    }
    const enteredLeadAssignmentIds = resolveEnteredLeadAssignmentIds(snap.inputs, resumedLeadSet);
    const resumedLeadAssignmentIds = [...resumedLeadSet];
    const participatingLeadAssignmentIds = [
      ...new Set([...enteredLeadAssignmentIds, ...resumedLeadAssignmentIds]),
    ];
    return {
      provenanceComplete: snap.provenanceComplete && !lookupFailed,
      lookupFailed,
      enteredLeadAssignmentIds,
      resumedLeadAssignmentIds,
      participatingLeadAssignmentIds,
    };
  }

  async function evaluateWorkerTurnPeerState(params: {
    sessionId: string;
    deliveredTurn?: ActiveTurnDeliveredSnapshot | null;
    finalText: string;
    status: 'done' | 'error';
    turnKey?: string;
  }): Promise<OrcaWorkerTurnPeerEvaluation> {
    if (!checkEnabled()) {
      return {
        enabled: false,
        enteredLeadAssignmentIds: [],
        resumedLeadAssignmentIds: [],
        waitingLeadAssignmentIds: [],
        uncertainLeadAssignmentIds: [],
        selfCancelledLeadAssignmentIds: [],
        suppressedReaskQuestionIds: [],
        notifiedMissingReplyQuestionIds: [],
        notifiedMutualWaitKeys: [],
        isPurePeerTurn: false,
      };
    }
    await flushPendingDeliveryConfirmations();
    const ctx = await deps.resolveTeamContext(params.sessionId);
    if (!ctx || ctx.role !== 'worker') {
      return {
        enabled: false,
        enteredLeadAssignmentIds: [],
        resumedLeadAssignmentIds: [],
        waitingLeadAssignmentIds: [],
        uncertainLeadAssignmentIds: [],
        selfCancelledLeadAssignmentIds: [],
        suppressedReaskQuestionIds: [],
        notifiedMissingReplyQuestionIds: [],
        notifiedMutualWaitKeys: [],
        isPurePeerTurn: false,
      };
    }
    const includeMessageIds: string[] = [];
    const turnClientIds = new Set<string>();
    for (const entry of params.deliveredTurn?.inputs ?? []) {
      if (entry.clientId) turnClientIds.add(entry.clientId);
      if (entry.sourceKind === 'orca-peer') {
        const msgId = entry.orcaPeer?.teamMessageId ?? entry.clientId;
        if (msgId) includeMessageIds.push(msgId);
        for (const alias of entry.mergedClientIds ?? []) {
          if (alias) includeMessageIds.push(alias);
        }
        for (const targetId of entry.orcaPeer?.replyToMessageIds ?? []) {
          if (targetId) includeMessageIds.push(targetId);
        }
        if (entry.orcaPeer?.replyToMessageId) {
          includeMessageIds.push(entry.orcaPeer.replyToMessageId);
        }
      } else if (entry.sourceKind !== 'orca-lead') {
        includeMessageIds.push(
          ...extractDeliveredTurnNoticeQuestionIds(entry, ALL_WAIT_NOTICE_PREFIXES).noticeIds,
        );
      }
    }
    const excludeNoticeClientIds: string[] = [];
    const liveActive = isSessionCurrentlyWorking(params.sessionId)
      ? (deps.getCoordinator()?.getActiveTurnDeliveredInputs(params.sessionId) ?? null)
      : null;
    if (liveActive && liveActive.inputs.length > 0) {
      for (const entry of liveActive.inputs) {
        if (entry.clientId && turnClientIds.has(entry.clientId)) continue;
        if (entry.sourceKind === 'orca-peer') {
          const msgId = entry.orcaPeer?.teamMessageId ?? entry.clientId;
          if (msgId) includeMessageIds.push(msgId);
          for (const targetId of entry.orcaPeer?.replyToMessageIds ?? []) {
            if (targetId) includeMessageIds.push(targetId);
          }
          if (entry.orcaPeer?.replyToMessageId) {
            includeMessageIds.push(entry.orcaPeer.replyToMessageId);
          }
        } else if (entry.sourceKind !== 'orca-lead') {
          const { noticeIds: nextTurnNoticeIds, effectiveClientId } = extractDeliveredTurnNoticeQuestionIds(
            entry,
            ALL_WAIT_NOTICE_PREFIXES,
          );
          if (nextTurnNoticeIds.length > 0) {
            excludeNoticeClientIds.push(entry.clientId);
            if (effectiveClientId && effectiveClientId !== entry.clientId) {
              excludeNoticeClientIds.push(effectiveClientId);
            }
            includeMessageIds.push(...nextTurnNoticeIds);
          }
        }
      }
    }
    const pendingQueueForEval = deps.getCoordinator()?.getQueueControlSnapshot(params.sessionId).pendingQueue ?? [];
    for (const queued of pendingQueueForEval) {
      if (!queued.clientId || turnClientIds.has(queued.clientId)) continue;
      const queuedNoticeIds = parseNoticeQuestionIds(queued.clientId, ALL_WAIT_NOTICE_PREFIXES);
      if (queuedNoticeIds.length > 0) {
        includeMessageIds.push(...queuedNoticeIds);
      }
    }

    const [roster, graphData] = await Promise.all([
      deps.resolveTeamById(ctx.teamId),
      deps.store.listTeamPeerGraph({
        teamId: ctx.teamId,
        mode: 'wait',
        ...(includeMessageIds.length > 0 ? { includeMessageIds } : {}),
        ...(excludeNoticeClientIds.length > 0 ? { excludeNoticeClientIds } : {}),
      }),
    ]);
    const graph = analyzeTeamPeerGraph(
      graphData.links,
      graphData.messages,
      graphData.closedByNoticeQuestionIds,
      graphData.uncertainByNoticeQuestionIds,
    );
    const workerBySession = new Map((roster?.workers ?? []).map((w) => [w.sessionId, w]));

    const resumedLeadSet = new Set<string>();
    const deliveredInputPeerIds = new Set<string>();
    const deliveredNoticeQuestionIds = new Set<string>();

    for (const entry of params.deliveredTurn?.inputs ?? []) {
      if (entry.sourceKind === 'orca-lead') {
        continue;
      } else if (entry.sourceKind === 'orca-peer') {
        const canonicalEntryId = graph.canonicalId(entry.orcaPeer?.teamMessageId ?? entry.clientId);
        deliveredInputPeerIds.add(canonicalEntryId);
        for (const alias of entry.mergedClientIds ?? []) {
          deliveredInputPeerIds.add(graph.canonicalId(alias));
        }
        const msgRec = graph.messagesById.get(canonicalEntryId);
        const replyTargets = [
          ...(entry.orcaPeer?.replyToMessageIds ?? []),
          ...(entry.orcaPeer?.replyToMessageId ? [entry.orcaPeer.replyToMessageId] : []),
          ...(msgRec?.replyToMessageIds ?? []),
        ];
        for (const rawTarget of replyTargets) {
          const q = graph.messagesById.get(graph.canonicalId(rawTarget)) ?? graph.messagesById.get(rawTarget);
          if (q && q.senderSessionId === params.sessionId && q.assignmentId) {
            resumedLeadSet.add(q.assignmentId);
          }
        }
      } else {
        const { noticeIds: effectiveNoticeIds } = extractDeliveredTurnNoticeQuestionIds(
          entry,
          ALL_WAIT_NOTICE_PREFIXES,
        );
        for (const qId of effectiveNoticeIds) {
          const canonQ = graph.canonicalId(qId);
          deliveredNoticeQuestionIds.add(qId);
          deliveredNoticeQuestionIds.add(canonQ);
          const q = graph.messagesById.get(canonQ) ?? graph.messagesById.get(qId);
          if (q && q.senderSessionId === params.sessionId && q.assignmentId) {
            resumedLeadSet.add(q.assignmentId);
          }
        }
      }
    }
    const enteredLeadSet = new Set<string>(
      resolveEnteredLeadAssignmentIds(params.deliveredTurn?.inputs ?? [], resumedLeadSet),
    );

    const mutualCycles = graph.detectIdleMutualWaitCycles(
      roster,
      params.sessionId,
      deliveredInputPeerIds,
      deliveredNoticeQuestionIds,
    );
    const mutualQuestionIds = new Set<string>();
    for (const cycle of mutualCycles) {
      for (const q of cycle.questions) mutualQuestionIds.add(q.id);
    }
    const notifiedMutualWaitKeys = roster
      ? await emitMutualWaitNotices(roster, mutualCycles).catch(() => [])
      : [];

    const activeReachable = graph.computeActiveReachableNodes(
      roster,
      params.sessionId,
      deliveredInputPeerIds,
      deliveredNoticeQuestionIds,
    );

    const waitingLeadSet = new Set<string>();
    const uncertainLeadSet = new Set<string>();
    const suppressedReaskSet = new Set<string>();

    const outgoingRequests = graphData.messages.filter(
      (msg) =>
        msg.channelKind === 'peer'
        && msg.expectsReply
        && msg.senderSessionId === params.sessionId,
    );
    const unnotifiedRemovedOutgoing = outgoingRequests.filter(
      (q) =>
        q.deliveryStatus === 'rejected'
        && q.errorCode === 'DELIVERY_REMOVED'
        && q.voidNotifiedAt === null
        && !deliveredNoticeQuestionIds.has(q.id)
        && !deliveredNoticeQuestionIds.has(graph.canonicalId(q.id)),
    );
    const unnotifiedVoidOutgoing = outgoingRequests.filter(
      (q) =>
        q.deliveryStatus === 'voided_disconnected'
        && q.voidNotifiedAt === null
        && !deliveredNoticeQuestionIds.has(q.id)
        && !deliveredNoticeQuestionIds.has(graph.canonicalId(q.id)),
    );
    const justClosedWithoutWakeIds = new Set<string>();
    if (unnotifiedRemovedOutgoing.length > 0 && checkEnabled() && deps.dispatchHostNotice) {
      const removedEmit = await emitRemovedNoticesOnce(unnotifiedRemovedOutgoing).catch(() => ({
        notifiedIds: [] as string[],
        closedWithoutWakeIds: [] as string[],
        hadRetryableFailure: true,
      }));
      for (const id of removedEmit.closedWithoutWakeIds) {
        justClosedWithoutWakeIds.add(id);
      }
    }
    if (unnotifiedVoidOutgoing.length > 0 && checkEnabled() && deps.dispatchHostNotice) {
      const voidEmit = await emitVoidNoticesWithOutcome(unnotifiedVoidOutgoing).catch(() => ({
        notifiedIds: [] as string[],
        closedWithoutWakeIds: [] as string[],
        hadRetryableFailure: true,
      }));
      for (const id of voidEmit.closedWithoutWakeIds) {
        justClosedWithoutWakeIds.add(id);
      }
    }
    const hasActiveDownstreamWait = (excludePeerSessionId?: string): boolean => {
      for (const q of outgoingRequests) {
        if (excludePeerSessionId && q.recipientSessionId === excludePeerSessionId) continue;
        const wait = graph.classifyOutgoingWait(
          q,
          deliveredInputPeerIds,
          deliveredNoticeQuestionIds,
          params.sessionId,
          justClosedWithoutWakeIds,
        );
        if (wait === 'reply_queued' || wait === 'request_uncertain' || wait === 'reply_uncertain') {
          return true;
        }
        if (wait === 'awaiting_reply') {
          const recipient = workerBySession.get(q.recipientSessionId);
          const activeEpoch = graph.activeLinkEpochByPair.get(pairKey(q.senderSessionId, q.recipientSessionId));
          if (
            recipient
            && isWorkerActiveStatus(recipient.status, recipient.archived)
            && activeEpoch !== undefined
            && q.linkEpoch === activeEpoch
            && !mutualQuestionIds.has(q.id)
            && (q.deliveryStatus === 'queued' || activeReachable.has(q.recipientSessionId))
          ) {
            return true;
          }
        }
      }
      return false;
    };

    for (const q of outgoingRequests) {
      const wait = graph.classifyOutgoingWait(
        q,
        deliveredInputPeerIds,
        deliveredNoticeQuestionIds,
        params.sessionId,
        justClosedWithoutWakeIds,
      );
      const bucket = q.assignmentId ?? '__default__';
      if (wait === 'reply_queued') {
        suppressedReaskSet.add(q.id);
        waitingLeadSet.add(bucket);
      } else if (wait === 'request_uncertain' || wait === 'reply_uncertain') {
        uncertainLeadSet.add(bucket);
        waitingLeadSet.add(bucket);
      } else if (wait === 'awaiting_reply') {
        if (deliveredNoticeQuestionIds.has(q.id)) continue;
        const recipient = workerBySession.get(q.recipientSessionId);
        const activeEpoch = graph.activeLinkEpochByPair.get(pairKey(q.senderSessionId, q.recipientSessionId));
        const linkValid = Boolean(
          recipient
          && isWorkerActiveStatus(recipient.status, recipient.archived)
          && activeEpoch !== undefined
          && q.linkEpoch === activeEpoch,
        );
        if (!linkValid) continue;
        if (mutualQuestionIds.has(q.id)) {
          waitingLeadSet.add(bucket);
          continue;
        }
        const recipientCanStillReply =
          q.deliveryStatus === 'queued'
          || activeReachable.has(q.recipientSessionId);
        if (recipientCanStillReply) {
          waitingLeadSet.add(bucket);
        }
      }
    }

    const notifiedMissingReplyQuestionIds: string[] = [];
    const hasOwnPendingQueue = sessionHasPendingQueueWork(params.sessionId);
    const incomingAcceptedOpen = graphData.messages.filter((msg) => {
      if (
        msg.channelKind !== 'peer'
        || !msg.expectsReply
        || msg.recipientSessionId !== params.sessionId
        || (msg.deliveryStatus !== 'accepted' && msg.deliveryStatus !== 'delivered')
      ) {
        return false;
      }
      return graph.classifyOutgoingWait(msg, deliveredInputPeerIds, deliveredNoticeQuestionIds) === 'awaiting_reply';
    });

    if (incomingAcceptedOpen.length > 0 && !hasOwnPendingQueue && deps.dispatchHostNotice) {
      const groupedBySender = new Map<string, OrcaTeamMessageRecord[]>();
      for (const q of incomingAcceptedOpen) {
        if (mutualQuestionIds.has(q.id)) continue;
        if (notifiedMissingReplyIds.has(q.id)) continue;
        const activeEpoch = graph.activeLinkEpochByPair.get(pairKey(q.senderSessionId, q.recipientSessionId));
        if (activeEpoch === undefined || q.linkEpoch !== activeEpoch) continue;
        const senderWorker = workerBySession.get(q.senderSessionId);
        if (!senderWorker || !isWorkerActiveStatus(senderWorker.status, senderWorker.archived)) continue;
        if (hasActiveDownstreamWait(undefined)) continue;
        const list = groupedBySender.get(q.senderSessionId) ?? [];
        list.push(q);
        groupedBySender.set(q.senderSessionId, list);
      }

      const explicitReplies: ExplicitTurnReply[] = [];
      for (const entry of params.deliveredTurn?.inputs ?? []) {
        if (entry.sourceKind !== 'orca-peer' || !entry.senderSessionId) continue;
        const canonIn = graph.canonicalId(entry.orcaPeer?.teamMessageId ?? entry.clientId);
        const replies = (graph.repliesByQuestionId.get(canonIn) ?? []).filter(
          (r) =>
            r.senderSessionId === params.sessionId
            && r.recipientSessionId === entry.senderSessionId
            && (r.deliveryStatus === 'accepted' || r.deliveryStatus === 'delivered' || r.deliveryStatus === 'queued'),
        );
        for (const r of replies) {
          explicitReplies.push({
            targetSessionId: r.recipientSessionId,
            replyToMessageIds: [...new Set([...r.replyToMessageIds, canonIn, entry.clientId])],
            delivered: true,
          });
        }
      }

      const attribution = params.deliveredTurn
        ? evaluateOrcaTurnAttribution({
            snapshot: params.deliveredTurn,
            explicitReplies,
            hasExecutableFollowUp: false,
            hasExplicitLeadReport: false,
          })
        : null;

      for (const [senderSessionId, missingQs] of groupedBySender.entries()) {
        const sortedIds = missingQs.map((q) => q.id).sort();
        const includeFinalText = Boolean(
          attribution?.canAutoForwardFinalTextToPeer
          && attribution.purePeerSenderSessionId === senderSessionId
          && params.status === 'done'
          && params.finalText.trim().length > 0,
        );
        const senderLabel = ctx.workerLabel ?? params.sessionId;
        const clientId =
          sortedIds.length === 1
            ? `orca-peer-noreply:${sortedIds[0]}`
            : `orca-peer-noreply:${sortedIds.join(',')}`;
        const rawContent = includeFinalText
          ? `[Host fallback: ${senderLabel} ended its turn without explicit send_to_peer for ${sortedIds.join(', ')}]\n\n${params.finalText.trim()}`
          : `Worker ${senderLabel} ended its turn with no follow-up and did not reply to ${sortedIds.join(', ')}.`;
        const agentText =
          `[Orca Host Notice (kind: peer_missing_reply, from_worker: ${senderLabel}, ` +
          `missing_message_ids: ${sortedIds.join(',')}, includes_final_text: ${includeFinalText})]\n${rawContent}`;
        const noticeRes = await deliverHostNoticeOnce({
          targetSessionId: senderSessionId,
          clientId,
          rawContent,
          agentText,
          senderLabel: 'Orca Host',
          context: `peer_missing_reply/${sortedIds.join(',')}`,
        });
        if (noticeRes.ok) {
          for (const id of sortedIds) notifiedMissingReplyIds.add(id);
          notifiedMissingReplyQuestionIds.push(...sortedIds);
        }
      }
    }

    const isPurePeerTurn =
      enteredLeadSet.size === 0
      && resumedLeadSet.size === 0
      && Boolean(
        params.deliveredTurn?.inputs.length
        && params.deliveredTurn.inputs.every((entry) => entry.sourceKind === 'orca-peer'),
      );

    const retryOriginIds = (params.deliveredTurn?.inputs ?? [])
      .filter((entry) => entry.sourceKind === 'orca-lead' && Boolean(entry.retrySourceClientId))
      .map((entry) => entry.retrySourceClientId as string);
    const settlementLookupIds = [...new Set([...enteredLeadSet, ...resumedLeadSet, ...retryOriginIds])];
    const persistedAssignmentSettlements: Record<string, OrcaLeadAssignmentSettlementState> = {};
    const persistedAssignmentReportCoverage: Record<string, OrcaLeadAssignmentReportCoverage> = {};
    for (const aid of settlementLookupIds) {
      const key = assignmentSettlementKey(ctx.teamId, params.sessionId, aid);
      const mem = recordedAssignmentSettlements.get(key);
      if (mem) persistedAssignmentSettlements[aid] = mem;
    }
    const covKeyPrefix = `${ctx.teamId}::${params.sessionId}::`;
    for (const [key, memCov] of recordedAssignmentReportCoverage.entries()) {
      if (!key.startsWith(covKeyPrefix)) continue;
      const aid = key.slice(covKeyPrefix.length);
      if (!aid) continue;
      const mergedCov = mergeCoverage(persistedAssignmentReportCoverage[aid], memCov);
      if (mergedCov) persistedAssignmentReportCoverage[aid] = mergedCov;
    }
    for (const msg of graphData.messages) {
      if (msg.channelKind !== 'peer' || msg.senderSessionId !== params.sessionId || !msg.assignmentId) continue;
      const stored = msg.references?.leadAssignmentSettlement;
      if (stored) {
        const merged = mergeSettlementState(persistedAssignmentSettlements[msg.assignmentId], stored);
        if (merged) persistedAssignmentSettlements[msg.assignmentId] = merged;
      }
      const storedCov = msg.references?.leadAssignmentReportCoverage;
      if (storedCov) {
        const mergedCov = mergeCoverage(persistedAssignmentReportCoverage[msg.assignmentId], storedCov);
        if (mergedCov) persistedAssignmentReportCoverage[msg.assignmentId] = mergedCov;
      }
    }
    if (settlementLookupIds.length > 0 && deps.store.getLeadAssignmentSettlements) {
      const storedMap = await deps.store.getLeadAssignmentSettlements({
        teamId: ctx.teamId,
        senderSessionId: params.sessionId,
        assignmentIds: settlementLookupIds,
      });
      for (const [aid, stored] of Object.entries(storedMap)) {
        const merged = mergeSettlementState(persistedAssignmentSettlements[aid], stored);
        if (merged) persistedAssignmentSettlements[aid] = merged;
      }
    }
    if (deps.store.getLeadAssignmentReportCoverage) {
      const storedCovMap = await deps.store.getLeadAssignmentReportCoverage({
        teamId: ctx.teamId,
        senderSessionId: params.sessionId,
      });
      for (const [aid, storedCov] of Object.entries(storedCovMap)) {
        const mergedCov = mergeCoverage(persistedAssignmentReportCoverage[aid], storedCov);
        if (mergedCov) persistedAssignmentReportCoverage[aid] = mergedCov;
      }
    }

    const selfCancelledLeadAssignmentIds = [...(cancelledWaitingAssignmentsBySender.get(params.sessionId) ?? [])];
    return {
      enabled: true,
      enteredLeadAssignmentIds: [...enteredLeadSet],
      resumedLeadAssignmentIds: [...resumedLeadSet],
      waitingLeadAssignmentIds: [...waitingLeadSet],
      uncertainLeadAssignmentIds: [...uncertainLeadSet],
      selfCancelledLeadAssignmentIds,
      suppressedReaskQuestionIds: [...suppressedReaskSet],
      notifiedMissingReplyQuestionIds,
      notifiedMutualWaitKeys,
      isPurePeerTurn,
      persistedAssignmentSettlements,
      persistedAssignmentReportCoverage,
    };
  }

  async function recordLeadAssignmentSettlement(params: {
    sessionId: string;
    assignmentId: string;
    settlement?: OrcaLeadAssignmentSettlementState | null;
    onlyIfCurrent?: OrcaLeadAssignmentSettlementState;
    reportCoverage?: OrcaLeadAssignmentReportCoverage;
    removeQueuedReportIds?: readonly string[];
  }): Promise<OrcaLeadAssignmentSettlementState | null> {
    if (!checkEnabled()) return null;
    const assignmentId = params.assignmentId.trim();
    if (!assignmentId) return null;
    const ctx = await deps.resolveTeamContext(params.sessionId);
    if (!ctx) return null;
    const key = assignmentSettlementKey(ctx.teamId, params.sessionId, assignmentId);
    const hasSettlementWrite = params.settlement !== undefined;
    const nextMem = hasSettlementWrite
      ? nextSettlementState(
          recordedAssignmentSettlements.get(key),
          params.settlement ?? null,
          params.onlyIfCurrent,
        )
      : recordedAssignmentSettlements.get(key);
    if (hasSettlementWrite) {
      if (nextMem) {
        recordedAssignmentSettlements.set(key, nextMem);
        const cancelledSet = cancelledWaitingAssignmentsBySender.get(params.sessionId);
        if (cancelledSet) {
          cancelledSet.delete(assignmentId);
          if (cancelledSet.size === 0) cancelledWaitingAssignmentsBySender.delete(params.sessionId);
        }
      } else {
        recordedAssignmentSettlements.delete(key);
      }
      if (params.settlement === null && params.onlyIfCurrent === 'error_settled' && !nextMem) {
        recordedAssignmentReportCoverage.delete(key);
      }
    }
    const normalizedRemoved = params.removeQueuedReportIds?.length
      ? normalizeReplyIds(undefined, [...params.removeQueuedReportIds])
      : [];
    const removedSet = new Set(normalizedRemoved);
    const existingCov = recordedAssignmentReportCoverage.get(key);
    const prunedMemCov =
      removedSet.size > 0 && existingCov
        ? normalizeCoverage({
            ...(existingCov.delivered ? { delivered: true } : {}),
            ...(existingCov.queuedReportIds
              ? {
                  queuedReportIds: existingCov.queuedReportIds.filter((id) => !removedSet.has(id)),
                }
              : {}),
          })
        : existingCov;
    const normalizedCov = normalizeCoverage(params.reportCoverage);
    if (normalizedCov || removedSet.size > 0) {
      const nextCov = mergeCoverage(prunedMemCov, normalizedCov);
      if (nextCov) recordedAssignmentReportCoverage.set(key, nextCov);
      else recordedAssignmentReportCoverage.delete(key);
    }
    if (!deps.store.recordLeadAssignmentSettlement) {
      return nextMem ?? null;
    }
    const storedEffective = await deps.store.recordLeadAssignmentSettlement({
      teamId: ctx.teamId,
      senderSessionId: params.sessionId,
      assignmentId,
      ...(hasSettlementWrite ? { settlement: params.settlement ?? null } : {}),
      ...(params.onlyIfCurrent ? { onlyIfCurrent: params.onlyIfCurrent } : {}),
      ...(normalizedCov ? { reportCoverage: normalizedCov } : {}),
      ...(normalizedRemoved.length > 0 ? { removeQueuedReportIds: normalizedRemoved } : {}),
    });
    const combined =
      !hasSettlementWrite
        ? (storedEffective ?? nextMem)
        : params.settlement === null
          ? (storedEffective ?? undefined)
          : mergeSettlementState(nextMem, storedEffective ?? undefined);
    if (combined) recordedAssignmentSettlements.set(key, combined);
    else if (hasSettlementWrite) recordedAssignmentSettlements.delete(key);
    return combined ?? null;
  }

  async function getLeadAssignmentReportCoverage(params: {
    sessionId: string;
    assignmentIds?: readonly string[];
  }): Promise<Record<string, OrcaLeadAssignmentReportCoverage>> {
    if (!checkEnabled()) return {};
    const ctx = await deps.resolveTeamContext(params.sessionId);
    if (!ctx) return {};
    const filterSet = params.assignmentIds
      ? new Set(normalizeReplyIds(undefined, [...params.assignmentIds]))
      : null;
    if (filterSet && filterSet.size === 0) return {};
    const result: Record<string, OrcaLeadAssignmentReportCoverage> = {};
    const keyPrefix = `${ctx.teamId}::${params.sessionId}::`;
    for (const [key, cov] of recordedAssignmentReportCoverage.entries()) {
      if (!key.startsWith(keyPrefix)) continue;
      const aid = key.slice(keyPrefix.length);
      if (filterSet && !filterSet.has(aid)) continue;
      const merged = mergeCoverage(result[aid], cov);
      if (merged) result[aid] = merged;
    }
    if (deps.store.getLeadAssignmentReportCoverage) {
      const storedMap = await deps.store.getLeadAssignmentReportCoverage({
        teamId: ctx.teamId,
        senderSessionId: params.sessionId,
        ...(filterSet ? { assignmentIds: [...filterSet] } : {}),
      });
      for (const [aid, storedCov] of Object.entries(storedMap)) {
        const merged = mergeCoverage(result[aid], storedCov);
        if (merged) result[aid] = merged;
      }
    }
    return result;
  }

  async function reconcileMissedDisableOnTakeover(params?: {
    teamId?: string;
    strict?: boolean;
    assertWrite?: () => void;
  }): Promise<{ reconciledTeams: string[]; voidedMessageIds: string[] }> {
    params?.assertWrite?.();
    if (disposed || checkEnvMode() !== 'on' || deps.isActiveContext?.() === false) {
      return { reconciledTeams: [], voidedMessageIds: [] };
    }
    const run = async (): Promise<{ reconciledTeams: string[]; voidedMessageIds: string[] }> => {
      params?.assertWrite?.();
      if (disposed || checkEnvMode() !== 'on' || deps.isActiveContext?.() === false) {
        return { reconciledTeams: [], voidedMessageIds: [] };
      }
      const settingsState = readDisableEpochState();
      if (!settingsState.ok) {
        throw new Error(`Orca peer collaboration settings unavailable (${settingsState.readStatus})`);
      }
      if (settingsState.effectiveEnabled && settingsState.disableEpoch === 0) {
        return { reconciledTeams: [], voidedMessageIds: [] };
      }
      const pendingTeams = await deps.store.listTeamsPendingDisableEpoch({
        deviceDisableEpoch: settingsState.disableEpoch,
        includeAllActive: settingsState.userDisabled,
        ...(params?.teamId ? { teamId: params.teamId } : {}),
      });
      params?.assertWrite?.();
      if (pendingTeams.length === 0) {
        return { reconciledTeams: [], voidedMessageIds: [] };
      }
      const reconciledTeams: string[] = [];
      const voidedMessageIds: string[] = [];
      for (const teamId of pendingTeams) {
        params?.assertWrite?.();
        if (disposed || deps.isActiveContext?.() === false) break;
        const hotOff = await handlePeerCollabHotDisabled({
          teamId,
          ...(settingsState.disableEpoch > 0 ? { advanceDisableEpoch: settingsState.disableEpoch } : {}),
          ...(params?.assertWrite ? { assertWrite: params.assertWrite } : {}),
        });
        reconciledTeams.push(teamId);
        for (const msg of hotOff.voidedMessages) {
          voidedMessageIds.push(msg.id);
        }
      }
      return { reconciledTeams, voidedMessageIds };
    };
    let promise: Promise<{ reconciledTeams: string[]; voidedMessageIds: string[] }>;
    if (params?.assertWrite) {
      const inflight = activeDisableReconcile;
      promise = (async () => {
        if (inflight) {
          await inflight.catch(() => undefined);
        }
        params.assertWrite?.();
        return run();
      })();
    } else if (!params?.teamId) {
      if (activeDisableReconcile) {
        promise = activeDisableReconcile;
      } else {
        const created = run().finally(() => {
          if (activeDisableReconcile === created) {
            activeDisableReconcile = null;
          }
        });
        activeDisableReconcile = created;
        promise = created;
      }
    } else {
      promise = run();
    }
    if (params?.strict) {
      return promise;
    }
    return promise.catch(() => ({ reconciledTeams: [], voidedMessageIds: [] }));
  }

  async function recoverPeerCollabOnStartup(params?: {
    teamId?: string;
    assertWrite?: () => void;
  }): Promise<OrcaPeerCollabStartupRecoveryResult> {
    const emptyResult: OrcaPeerCollabStartupRecoveryResult = {
      enabled: false,
      teamIds: [],
      restoredSessions: [],
      resumedSessions: [],
      notifiedVoidMessageIds: [],
      notifiedReviewKeys: [],
      reviewNoticeReceipts: [],
      notifiedWaitKeys: [],
      notifiedMutualWaitKeys: [],
    };
    let writeAdmissionRejected = false;
    const checkWriteAdmission = params?.assertWrite
      ? () => {
          try {
            params.assertWrite!();
          } catch (err) {
            writeAdmissionRejected = true;
            throw err;
          }
        }
      : undefined;
    checkWriteAdmission?.();
    const settingsState = readDisableEpochState();
    if (!settingsState.ok) {
      return emptyResult;
    }
    if (settingsState.envMode === 'on') {
      try {
        await reconcileMissedDisableOnTakeover({
          ...(params?.teamId ? { teamId: params.teamId } : {}),
          strict: true,
          ...(checkWriteAdmission ? { assertWrite: checkWriteAdmission } : {}),
        });
      } catch (err) {
        if (writeAdmissionRejected) {
          throw err;
        }
        checkWriteAdmission?.();
        return emptyResult;
      }
    }
    checkWriteAdmission?.();
    if (!checkEnabled()) {
      return emptyResult;
    }
    await flushPendingDeliveryConfirmations();
    checkWriteAdmission?.();
    const teamIds = params?.teamId
      ? [params.teamId]
      : await deps.store.listActivePeerCollabTeams();
    checkWriteAdmission?.();
    const coordinator = deps.getCoordinator();
    const restoredSessions: string[] = [];
    const resumedSessions: string[] = [];
    const notifiedVoidMessageIds: string[] = [];
    const notifiedReviewKeys: string[] = [];
    const reviewNoticeReceipts: OrcaPendingReviewNoticeResult[] = [];
    const notifiedWaitKeys: string[] = [];
    const notifiedMutualWaitKeys: string[] = [];

    for (const teamId of teamIds) {
      checkWriteAdmission?.();
      const roster = await deps.resolveTeamById(teamId).catch(() => null);
      checkWriteAdmission?.();
      if (!roster || roster.status !== 'active') continue;
      const localWorkers = roster.workers.filter((w) => isWorkerActiveStatus(w.status, w.archived) && !w.isRemote);
      const sessionIds = [roster.leadSessionId, ...localWorkers.map((w) => w.sessionId)];

      if (coordinator) {
        for (const sid of sessionIds) {
          checkWriteAdmission?.();
          try {
            await coordinator.ensureQueueRestored(sid);
            restoredSessions.push(sid);
          } catch {
          }
        }
      }
      checkWriteAdmission?.();

      const excludeClientIds = new Set<string>();
      if (coordinator) {
        for (const sid of sessionIds) {
          for (const item of coordinator.getQueueControlSnapshot(sid).pendingQueue) {
            excludeClientIds.add(item.clientId);
            if (isOrcaPeerDeliveryItem(item)) excludeClientIds.add(peerMessageIdOf(item));
            for (const absorbed of item.mergedDeliveryClientIds ?? []) {
              if (absorbed) excludeClientIds.add(absorbed);
            }
          }
        }
      }
      checkWriteAdmission?.();
      await deps.store
        .reconcileConfirmedPendingPeerMessages({
          teamId,
          ...(excludeClientIds.size > 0 ? { excludeClientIds: [...excludeClientIds] } : {}),
          now: now(),
        })
        .catch(() => []);
      checkWriteAdmission?.();

      const tombEvidence = await collectDisconnectQueueEvidence(sessionIds, { isolateSessionErrors: true });
      checkWriteAdmission?.();
      const tombExclude = new Set<string>([...excludeClientIds, ...tombEvidence.excludeMessageIds]);
      await deps.store
        .reconcileTombstonedPeerMessages({
          teamId,
          ...(tombExclude.size > 0 ? { excludeClientIds: [...tombExclude] } : {}),
          ...(tombEvidence.confirmedQueuedMessageIds.length > 0
            ? { confirmedQueuedMessageIds: tombEvidence.confirmedQueuedMessageIds }
            : {}),
          restoredQueueSessionIds: tombEvidence.restoredQueueSessionIds,
          ...(tombEvidence.unavailableQueueSessionIds.length > 0
            ? { excludeRecipientSessionIds: tombEvidence.unavailableQueueSessionIds }
            : {}),
          now: now(),
        })
        .catch(() => ({ ok: false as const, errorCode: 'STORAGE_UNAVAILABLE', message: 'unavailable' }));
      checkWriteAdmission?.();

      const voidRes = await flushPendingVoidNotices({ teamId }).catch(() => ({ notifiedMessageIds: [] }));
      notifiedVoidMessageIds.push(...voidRes.notifiedMessageIds);
      checkWriteAdmission?.();

      const removedRes = await flushPendingRemovedNotices({ teamId }).catch(() => ({
        notifiedMessageIds: [],
        hadRetryableFailure: true,
      }));
      notifiedWaitKeys.push(...removedRes.notifiedMessageIds);
      checkWriteAdmission?.();

      if (coordinator) {
        for (const worker of localWorkers) {
          checkWriteAdmission?.();
          const sid = worker.sessionId;
          const hasRunnableItems = coordinator.hasQueuedItemWhere(
            sid,
            (item) => !item.held && !isUncertainIsolatedQueueItem(item),
          );
          if (!isSessionCurrentlyWorking(sid) && hasRunnableItems) {
            const resumed = deps.resumeWorkerQueueForRecovery
              ? deps.resumeWorkerQueueForRecovery(sid)
              : coordinator.resumeRestoredQueueForStartup(sid);
            if (resumed) resumedSessions.push(sid);
          }
        }
      }

      const graphData = await deps.store.listTeamPeerGraph({ teamId, mode: 'wait' });
      checkWriteAdmission?.();
      const graph = analyzeTeamPeerGraph(
        graphData.links,
        graphData.messages,
        graphData.closedByNoticeQuestionIds,
        graphData.uncertainByNoticeQuestionIds,
      );
      const cycles = graph.detectIdleMutualWaitCycles(roster);
      const mutualKeys = await emitMutualWaitNotices(roster, cycles).catch(() => []);
      notifiedMutualWaitKeys.push(...mutualKeys);
      checkWriteAdmission?.();
      const mutualQIds = new Set<string>(cycles.flatMap((c) => c.questions.map((q) => q.id)));
      const activeReachable = graph.computeActiveReachableNodes(roster);

      if (deps.dispatchHostNotice) {
        const workerBySession = new Map(roster.workers.map((w) => [w.sessionId, w]));
        for (const msg of graphData.messages) {
          if (
            msg.channelKind !== 'peer'
            || !msg.expectsReply
            || (msg.deliveryStatus !== 'accepted' && msg.deliveryStatus !== 'delivered')
          ) {
            continue;
          }
          if (mutualQIds.has(msg.id)) continue;
          if (graph.classifyOutgoingWait(msg) !== 'awaiting_reply') continue;
          const recipient = workerBySession.get(msg.recipientSessionId);
          const activeEpoch = graph.activeLinkEpochByPair.get(pairKey(msg.senderSessionId, msg.recipientSessionId));
          const recipientGoneOrDisconnected =
            !recipient
            || !isWorkerActiveStatus(recipient.status, recipient.archived)
            || activeEpoch === undefined
            || msg.linkEpoch !== activeEpoch;
          const recipientIdleNoFollowUp =
            !recipientGoneOrDisconnected
            && !activeReachable.has(msg.recipientSessionId);
          if (!recipientGoneOrDisconnected && !recipientIdleNoFollowUp) continue;
          checkWriteAdmission?.();
          const kind = recipientGoneOrDisconnected ? 'peer_unavailable_unanswered' : 'peer_missing_reply';
          const clientId = recipientGoneOrDisconnected
            ? `orca-peer-archived:${msg.id}`
            : `orca-peer-noreply:${msg.id}`;
          const rawContent = recipientGoneOrDisconnected
            ? `Peer ${msg.recipientSessionId} is no longer connected/active to reply to ${msg.id}.`
            : `Peer ${msg.recipientSessionId} recovered idle with no follow-up and did not reply to ${msg.id}.`;
          const agentText =
            `[Orca Host Notice (kind: ${kind}, message_id: ${msg.id}, recipient: ${msg.recipientSessionId}` +
            `${msg.assignmentId ? `, assignment_id: ${msg.assignmentId}` : ''})]\n${rawContent}`;
          const noticeRes = await deliverHostNoticeOnce({
            targetSessionId: msg.senderSessionId,
            clientId,
            rawContent,
            agentText,
            senderLabel: 'Orca Host',
            context: `peer_recovery_wait/${msg.id}`,
          });
          if (noticeRes.ok) notifiedWaitKeys.push(msg.id);
        }
      }

      checkWriteAdmission?.();
      let reviewOutcome: { notifiedKeys: string[]; receipts: OrcaPendingReviewNoticeResult[] } = {
        notifiedKeys: [],
        receipts: [],
      };
      let reviewEmitFailed = false;
      try {
        reviewOutcome = await emitPendingReviewNoticesForTeam(teamId);
      } catch {
        checkWriteAdmission?.();
        reviewEmitFailed = true;
      }
      if (reviewEmitFailed || hasRetryableReviewNoticeFailure(reviewOutcome.receipts)) {
        pendingReviewEmitTeams.set(teamId, 0);
        scheduleHostBackgroundConvergence();
      }
      notifiedReviewKeys.push(...reviewOutcome.notifiedKeys);
      reviewNoticeReceipts.push(...reviewOutcome.receipts);
    }

    return {
      enabled: true,
      teamIds,
      restoredSessions,
      resumedSessions,
      notifiedVoidMessageIds,
      notifiedReviewKeys,
      reviewNoticeReceipts,
      notifiedWaitKeys,
      notifiedMutualWaitKeys,
    };
  }

  async function handlePeerCollabHotDisabled(params: {
    teamId: string;
    advanceDisableEpoch?: number;
    assertWrite?: () => void;
  }): Promise<OrcaPeerHotOffResult> {
    params.assertWrite?.();
    await flushPendingDeliveryConfirmations();
    params.assertWrite?.();
    const roster = await deps.resolveTeamById(params.teamId).catch(() => null);
    params.assertWrite?.();
    const affectedSessions = new Set<string>((roster?.workers ?? []).map((w) => w.sessionId));
    const evidence = await collectDisconnectQueueEvidence(affectedSessions);
    params.assertWrite?.();
    const voidedMessages = await deps.store.voidPendingForTeam({
      teamId: params.teamId,
      reasonCode: 'PEER_COLLAB_DISABLED',
      reasonMessage: 'Orca peer collaboration was disabled',
      ...(evidence.excludeMessageIds.length > 0 ? { excludeMessageIds: evidence.excludeMessageIds } : {}),
      ...(evidence.confirmedQueuedMessageIds.length > 0
        ? { confirmedQueuedMessageIds: evidence.confirmedQueuedMessageIds }
        : {}),
      ...(params.advanceDisableEpoch && params.advanceDisableEpoch > 0
        ? { advanceDisableEpoch: params.advanceDisableEpoch }
        : {}),
      now: now(),
    });
    for (const msg of voidedMessages) {
      discardFromCoordinator(msg.recipientSessionId, msg.id);
    }
    await emitVoidNoticesOnce(voidedMessages);

    const notifiedWaitQuestionIds: string[] = [];
    if (deps.dispatchHostNotice) {
      const graphData = await deps.store.listTeamPeerGraph({ teamId: params.teamId, mode: 'wait' }).catch(() => null);
      if (graphData) {
        const graph = analyzeTeamPeerGraph(
          graphData.links,
          graphData.messages,
          graphData.closedByNoticeQuestionIds,
          graphData.uncertainByNoticeQuestionIds,
        );
        for (const msg of graphData.messages) {
          if (
            msg.channelKind !== 'peer'
            || !msg.expectsReply
            || (msg.deliveryStatus !== 'accepted' && msg.deliveryStatus !== 'delivered')
          ) {
            continue;
          }
          if (graph.classifyOutgoingWait(msg) !== 'awaiting_reply') continue;
          params.assertWrite?.();
          const rawContent = `Orca peer collaboration was disabled while waiting for reply to ${msg.id}.`;
          const agentText =
            `[Orca Host Notice (kind: peer_collab_disabled, message_id: ${msg.id}, recipient: ${msg.recipientSessionId}` +
            `${msg.assignmentId ? `, assignment_id: ${msg.assignmentId}` : ''})]\n${rawContent}`;
          const res = await deliverHostNoticeOnce({
            targetSessionId: msg.senderSessionId,
            clientId: `orca-peer-hotoff:${msg.id}`,
            rawContent,
            agentText,
            senderLabel: 'Orca Host',
            context: `peer_hotoff_wait/${msg.id}`,
          });
          if (res.ok) notifiedWaitQuestionIds.push(msg.id);
        }
      }
    }
    return { voidedMessages, notifiedWaitQuestionIds };
  }

  async function listTeamMessages(params: {
    teamId: string;
    callerSessionId: string;
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
    summaryMaxChars?: number;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled', messages: [] as [] };
    }
    const callerCtx = await deps.resolveTeamContext(params.callerSessionId);
    if (!callerCtx || callerCtx.teamId !== params.teamId) {
      return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message: 'Caller does not belong to this team', messages: [] as [] };
    }
    const messages = await deps.store.listMessages({
      teamId: params.teamId,
      callerSessionId: params.callerSessionId,
      callerRole: callerCtx.role,
      ...(params.channelKind ? { channelKind: params.channelKind } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.summaryMaxChars !== undefined ? { summaryMaxChars: params.summaryMaxChars } : {}),
    });
    return { ok: true as const, messages };
  }

  async function getTeamMessageDetail(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    const callerCtx = await deps.resolveTeamContext(params.callerSessionId);
    if (!callerCtx || callerCtx.teamId !== params.teamId) {
      return { ok: false as const, errorCode: 'NOT_AUTHORIZED', message: 'Caller does not belong to this team' };
    }
    const res = await deps.store.getMessageById({
      teamId: params.teamId,
      messageId: params.messageId,
      callerSessionId: params.callerSessionId,
      callerRole: callerCtx.role,
    });
    if (!res.ok) {
      return { ok: false as const, errorCode: res.errorCode, message: res.message };
    }
    if (!res.message) {
      return { ok: false as const, errorCode: 'NOT_FOUND', message: 'Team message not found' };
    }
    if (isInvalidatedPeerMessageStatus(res.message.deliveryStatus)) {
      return {
        ok: false as const,
        errorCode: 'MESSAGE_BODY_UNAVAILABLE',
        message: 'Message body is unavailable because the message was cancelled, merged, or voided',
        record: { ...res.message, body: '' },
      };
    }
    return { ok: true as const, message: res.message };
  }

  async function authorizeSessionQueueRead(
    targetSessionId: string,
    callerSessionId?: string,
  ): Promise<OrcaPeerAuthVerdict> {
    if (!checkEnabled()) return { allowed: true };
    if (!callerSessionId || callerSessionId === targetSessionId) return { allowed: true };
    const [targetCtx, callerCtx] = await Promise.all([
      deps.resolveTeamContext(targetSessionId),
      deps.resolveTeamContext(callerSessionId),
    ]);
    if (!targetCtx) return { allowed: true };
    if (!callerCtx || callerCtx.teamId !== targetCtx.teamId) {
      return {
        allowed: false,
        errorCode: 'NOT_AUTHORIZED',
        message: 'Cross-team or external direct queue inspection is not authorized for Orca team members',
      };
    }
    if (callerCtx.role === 'lead') return { allowed: true };
    return {
      allowed: false,
      errorCode: 'NOT_AUTHORIZED',
      message: 'Orca workers cannot directly inspect another team member raw session queue',
    };
  }

  async function authorizeOrdinarySessionSend(
    targetSessionId: string,
    callerSessionId?: string,
  ): Promise<OrcaPeerAuthVerdict> {
    if (!checkEnabled()) return { allowed: true };
    if (!callerSessionId || callerSessionId === targetSessionId) return { allowed: true };
    const [targetCtx, callerCtx] = await Promise.all([
      deps.resolveTeamContext(targetSessionId),
      deps.resolveTeamContext(callerSessionId),
    ]);
    if (callerCtx?.role === 'worker' && targetCtx) {
      return {
        allowed: false,
        errorCode: 'NOT_AUTHORIZED',
        message: 'Orca workers cannot bypass team links via ordinary session send',
      };
    }
    if (targetCtx?.role === 'worker' && callerCtx && callerCtx.teamId !== targetCtx.teamId) {
      return {
        allowed: false,
        errorCode: 'NOT_AUTHORIZED',
        message: 'Cross-team ordinary session send to an Orca worker is not authorized',
      };
    }
    return { allowed: true };
  }

  function formatBoardSummary(raw: string, maxChars = 280): { summary: string; truncated: boolean } {
    const collapsed = raw.replace(/\s+/g, ' ').trim();
    if (!collapsed) return { summary: '', truncated: false };
    const chars = Array.from(collapsed);
    if (chars.length <= maxChars) return { summary: collapsed, truncated: false };
    return { summary: `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`, truncated: true };
  }

  function toBoardReviewNotices(
    rec: OrcaTeamMessageRecord,
  ): Record<string, OrcaBoardReviewNoticePairSummary> | null {
    const stored = rec.references?.reviewNotices;
    if (!stored) return null;
    const out: Record<string, OrcaBoardReviewNoticePairSummary> = {};
    for (const [correctionId, pair] of Object.entries(stored)) {
      out[correctionId] = {
        lead: pair.lead
          ? {
              clientId: pair.lead.clientId,
              targetSessionId: pair.lead.targetSessionId,
              state: pair.lead.state,
              errorCode: pair.lead.errorCode ?? null,
              updatedAt: pair.lead.updatedAt ?? null,
            }
          : null,
        reporter: pair.reporter
          ? {
              clientId: pair.reporter.clientId,
              targetSessionId: pair.reporter.targetSessionId,
              state: pair.reporter.state,
              errorCode: pair.reporter.errorCode ?? null,
              updatedAt: pair.reporter.updatedAt ?? null,
            }
          : null,
      };
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  function toBoardMessageSummary(
    rec: OrcaTeamMessageRecord,
    bodyTruncated: boolean,
  ): OrcaBoardMessageSummary {
    const invalidated = isInvalidatedPeerMessageStatus(rec.deliveryStatus);
    return {
      id: rec.id,
      teamId: rec.teamId,
      senderSessionId: rec.senderSessionId,
      recipientSessionId: rec.recipientSessionId,
      requestId: rec.requestId,
      channelKind: rec.channelKind,
      linkEpoch: rec.linkEpoch,
      messageKind: rec.messageKind,
      expectsReply: rec.expectsReply,
      replyToMessageIds: [...rec.replyToMessageIds],
      correctsMessageId: rec.correctsMessageId,
      adoptedMessageIds: [...rec.adoptedMessageIds],
      assignmentId: rec.assignmentId,
      summary: invalidated ? '' : rec.body,
      bodyTruncated: invalidated ? false : bodyTruncated,
      deliveryMode: rec.deliveryMode,
      deliveryStatus: rec.deliveryStatus,
      mergedIntoMessageId: rec.mergedIntoMessageId,
      errorCode: rec.errorCode,
      errorMessage: invalidated ? null : rec.errorMessage,
      voidNotifiedAt: rec.voidNotifiedAt,
      revision: rec.revision,
      changeSeq: rec.changeSeq,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      reviewNotices: toBoardReviewNotices(rec),
    };
  }

  function toBoardLinkView(link: OrcaTeamLinkRecord): OrcaBoardLinkView {
    return {
      id: link.id,
      teamId: link.teamId,
      memberASessionId: link.memberASessionId,
      memberBSessionId: link.memberBSessionId,
      status: link.status,
      decisionSource: link.decisionSource,
      linkEpoch: link.linkEpoch,
      createdAt: link.createdAt,
      updatedAt: link.updatedAt,
    };
  }

  async function authorizeBoardCaller(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
  }): Promise<{ ok: true; roster: OrcaPeerTeamRoster } | OrcaBoardErrorResponse> {
    if (!checkEnabled()) {
      return { ok: false, errorCode: 'FEATURE_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    const roster = await deps.resolveTeamById(params.teamId);
    if (!roster) {
      return { ok: false, errorCode: 'TEAM_NOT_FOUND', message: 'Orca team not found' };
    }
    if (params.callerRole === 'lead') {
      if (roster.leadSessionId !== params.callerSessionId) {
        return { ok: false, errorCode: 'NOT_AUTHORIZED', message: 'Caller is not the Lead of this team' };
      }
      return { ok: true, roster };
    }
    const isMemberWorker = roster.workers.some((w) => w.sessionId === params.callerSessionId);
    if (!isMemberWorker) {
      return { ok: false, errorCode: 'NOT_AUTHORIZED', message: 'Caller is not a worker in this team' };
    }
    return { ok: true, roster };
  }

  async function buildLiveQueueOverlay(
    roster: OrcaPeerTeamRoster,
    callerRole: OrcaBoardCallerRole,
    callerSessionId: string,
  ): Promise<OrcaBoardLiveQueueOverlay> {
    const coordinator = deps.getCoordinator();
    const recipientBusyBySession: Record<string, boolean> = {};
    const queuePausedBySession: Record<string, boolean> = {};
    const queueRestoredBySession: Record<string, boolean> = {};
    const queuedByMessageId: Record<string, OrcaBoardLiveQueueEntry> = {};
    const queuedReviewNoticesByClientId: Record<string, OrcaBoardLiveReviewNoticeEntry> = {};
    let visibleSessions: string[];
    if (callerRole === 'lead') {
      visibleSessions = [roster.leadSessionId, ...roster.workers.map((w) => w.sessionId)];
    } else {
      const links = await deps.store.listLinks({
        teamId: roster.teamId,
        memberSessionId: callerSessionId,
        activeOnly: true,
      });
      const allowed = new Set<string>([callerSessionId]);
      for (const link of links) {
        allowed.add(link.memberASessionId);
        allowed.add(link.memberBSessionId);
      }
      visibleSessions = [...allowed];
    }
    const capturedAccountScopeId = resolveAccountScopeId();
    const capturedSyncEpoch = syncEpoch;
    const liveQueueSnapshotSeq = ++liveQueueSeq;
    if (coordinator) {
      for (const sid of visibleSessions) {
        const restored = typeof coordinator.isQueueRestored === 'function' ? coordinator.isQueueRestored(sid) : true;
        queueRestoredBySession[sid] = restored;
        const projection = coordinator.getProjection(sid);
        recipientBusyBySession[sid] = Boolean(deps.isSessionWorking?.(sid) || projection.turnInProgress);
        queuePausedBySession[sid] = Boolean(
          (typeof coordinator.isQueuePaused === 'function' && coordinator.isQueuePaused(sid))
          || projection.queuePaused,
        );
        const snapshot = coordinator.getQueueControlSnapshot(sid);
        const inspection = coordinator.getQueueInspection(sid);
        const consumingIds = new Set(inspection.filter((e) => e.consuming).map((e) => e.queuedMessageId));
        const steeringIds = new Set(snapshot.steeringQueueClientIds);
        for (let idx = 0; idx < snapshot.pendingQueue.length; idx += 1) {
          const item = snapshot.pendingQueue[idx]!;
          if (isOrcaPeerDeliveryItem(item)) {
            const peerMeta = item.orcaPeerDelivery;
            const senderSessionId =
              item.origin?.kind === 'orca' && typeof item.origin.senderSessionId === 'string'
                ? item.origin.senderSessionId
                : '';
            if (callerRole !== 'lead' && senderSessionId !== callerSessionId && sid !== callerSessionId) {
              continue;
            }
            const messageId = peerMessageIdOf(item);
            const isConsuming = consumingIds.has(item.clientId) || consumingIds.has(messageId);
            const isUncertain = isUncertainPeerDeliveryItem(item);
            const isSpecial =
              peerMeta?.messageKind === 'reply'
              || peerMeta?.messageKind === 'correction'
              || Boolean(peerMeta?.correctsMessageId)
              || Boolean(peerMeta?.replyToMessageId)
              || Boolean(peerMeta?.replyToMessageIds?.length);
            const canMutate = !isConsuming && !isUncertain && !item.held && senderSessionId === callerSessionId;
            queuedByMessageId[messageId] = {
              messageId,
              recipientSessionId: sid,
              senderSessionId,
              position: idx,
              deliveryMode: steeringIds.has(item.clientId) ? 'steer' : 'queue',
              mergedMessageIds: [...(item.mergedDeliveryClientIds ?? [])],
              held: Boolean(item.held),
              consuming: isConsuming,
              editable: canMutate,
              cancellable: canMutate,
              mergeable: canMutate && !isSpecial,
            };
            continue;
          }
          const reviewClientId = resolveOrcaReviewNoticeClientId(item);
          if (!reviewClientId) continue;
          const reviewRef = parseReviewNoticeClientId(reviewClientId);
          if (!reviewRef) continue;
          if (callerRole !== 'lead' && sid !== callerSessionId) continue;
          const isConsuming = consumingIds.has(item.clientId) || consumingIds.has(reviewClientId);
          queuedReviewNoticesByClientId[reviewClientId] = {
            clientId: reviewClientId,
            reportMessageId: reviewRef.reportMessageId,
            correctionId: reviewRef.correctionId,
            recipientRole: reviewRef.recipient,
            targetSessionId: sid,
            position: idx,
            deliveryMode: steeringIds.has(item.clientId) ? 'steer' : 'queue',
            held: Boolean(item.held),
            consuming: isConsuming,
          };
        }
      }
    }
    return {
      teamId: roster.teamId,
      accountScopeId: capturedAccountScopeId,
      hostInstanceId,
      syncEpoch: capturedSyncEpoch,
      liveQueueSeq: liveQueueSnapshotSeq,
      recipientBusyBySession,
      queuePausedBySession,
      queueRestoredBySession,
      queuedByMessageId,
      queuedReviewNoticesByClientId,
      updatedAt: now(),
    };
  }

  function getBoardIdentity() {
    return {
      hostInstanceId,
      syncEpoch,
      accountScopeId: resolveAccountScopeId(),
    };
  }

  function canonicalBoardPairKey(a: string, b: string): string | null {
    const left = a.trim();
    const right = b.trim();
    if (!left || !right || left === right) return null;
    return left < right ? `${left}::${right}` : `${right}::${left}`;
  }

  async function getBoardSnapshot(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
    beforeCursor?: OrcaBoardPageCursor;
    summaryMaxChars?: number;
    includeLinks?: boolean;
    includeLiveQueue?: boolean;
    includeDisconnectPreview?: boolean;
    disconnectPreviewPairs?: OrcaBoardPairRef[];
  }): Promise<OrcaBoardSnapshotResponse | OrcaBoardErrorResponse> {
    const auth = await authorizeBoardCaller(params);
    if (!auth.ok) return auth;
    let requestedPairKeys: string[] | undefined;
    if (params.includeDisconnectPreview && params.disconnectPreviewPairs !== undefined) {
      const pairKeySet = new Set<string>();
      for (const pair of params.disconnectPreviewPairs) {
        const key = canonicalBoardPairKey(pair.memberASessionId, pair.memberBSessionId);
        if (!key) {
          return {
            ok: false,
            errorCode: 'INVALID_PARAMS',
            message: 'Invalid disconnectPreviewPairs entry',
          };
        }
        pairKeySet.add(key);
      }
      requestedPairKeys = [...pairKeySet].sort();
    }
    const excludeSet = new Set<string>([...pendingDeliveryConfirmations.keys(), ...inFlightPeerDispatches]);
    const confirmedQueuedSet = new Set<string>();
    const restoredQueueSessionSet = new Set<string>();
    const unavailableQueueSessionSet = new Set<string>();
    const checkedQueueSessionSet = new Set<string>();
    const mergePreviewEvidence = async (sessionIds: Iterable<string>) => {
      const toCheck: string[] = [];
      for (const sid of sessionIds) {
        if (!sid || checkedQueueSessionSet.has(sid)) continue;
        checkedQueueSessionSet.add(sid);
        toCheck.push(sid);
      }
      if (toCheck.length === 0) return;
      const evidence = await collectDisconnectQueueEvidence(toCheck, { isolateSessionErrors: true });
      for (const id of evidence.excludeMessageIds) excludeSet.add(id);
      for (const id of evidence.confirmedQueuedMessageIds) confirmedQueuedSet.add(id);
      for (const id of excludeSet) confirmedQueuedSet.delete(id);
      for (const sid of evidence.restoredQueueSessionIds) restoredQueueSessionSet.add(sid);
      for (const sid of evidence.unavailableQueueSessionIds) {
        unavailableQueueSessionSet.add(sid);
        restoredQueueSessionSet.delete(sid);
      }
    };
    if (params.includeDisconnectPreview && (requestedPairKeys === undefined || requestedPairKeys.length > 0)) {
      const activeLinks = await deps.store.listLinks({
        teamId: params.teamId,
        activeOnly: true,
        ...(params.callerRole === 'worker' ? { memberSessionId: params.callerSessionId } : {}),
      });
      const requestedPairKeySet = requestedPairKeys ? new Set(requestedPairKeys) : null;
      const candidateSessions = new Set<string>();
      for (const link of activeLinks) {
        if (link.status !== 'active') continue;
        const key = `${link.memberASessionId}::${link.memberBSessionId}`;
        if (requestedPairKeySet !== null && !requestedPairKeySet.has(key)) continue;
        candidateSessions.add(link.memberASessionId);
        candidateSessions.add(link.memberBSessionId);
      }
      await mergePreviewEvidence(candidateSessions);
    }
    const readSnapshotPage = () =>
      deps.store.getBoardSnapshotPage({
        teamId: params.teamId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        ...(params.channelKind ? { channelKind: params.channelKind } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.beforeCursor ? { beforeCursor: params.beforeCursor } : {}),
        ...(params.summaryMaxChars !== undefined ? { summaryMaxChars: params.summaryMaxChars } : {}),
        ...(params.includeLinks !== undefined ? { includeLinks: params.includeLinks } : {}),
        ...(params.includeDisconnectPreview ? { includeDisconnectPreview: true } : {}),
        ...(requestedPairKeys !== undefined ? { disconnectPreviewPairKeys: requestedPairKeys } : {}),
        ...(params.includeDisconnectPreview && excludeSet.size > 0
          ? { excludeMessageIds: [...excludeSet] }
          : {}),
        ...(params.includeDisconnectPreview && confirmedQueuedSet.size > 0
          ? { confirmedQueuedMessageIds: [...confirmedQueuedSet] }
          : {}),
        ...(params.includeDisconnectPreview
          ? {
              restoredQueueSessionIds: [...restoredQueueSessionSet],
              unavailableQueueSessionIds: [...unavailableQueueSessionSet],
              checkedQueueSessionIds: [...checkedQueueSessionSet],
            }
          : {}),
      });
    let page = await readSnapshotPage();
    if (page.ok && params.includeDisconnectPreview && page.data.disconnectPreviewByPair) {
      const missingSessions = new Set<string>();
      for (const entry of Object.values(page.data.disconnectPreviewByPair)) {
        if (!checkedQueueSessionSet.has(entry.memberASessionId)) {
          missingSessions.add(entry.memberASessionId);
        }
        if (!checkedQueueSessionSet.has(entry.memberBSessionId)) {
          missingSessions.add(entry.memberBSessionId);
        }
      }
      if (missingSessions.size > 0) {
        await mergePreviewEvidence(missingSessions);
        page = await readSnapshotPage();
      }
    }
    if (!page.ok) {
      return { ok: false, errorCode: page.errorCode, message: page.message };
    }
    const data = page.data;
    const liveQueue = params.includeLiveQueue
      ? await buildLiveQueueOverlay(auth.roster, params.callerRole, params.callerSessionId)
      : undefined;
    return {
      ok: true,
      cursor: {
        accountScopeId: resolveAccountScopeId(),
        hostInstanceId,
        dbInstanceId: data.dbInstanceId,
        syncEpoch,
        teamId: data.teamId,
        teamCreatedAt: data.teamCreatedAt,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        channelKind: params.channelKind ?? null,
        boardEpoch: data.boardEpoch,
        afterSeq: data.latestSeq,
      },
      teamStatus: data.teamStatus,
      messages: data.messages.map((rec) => toBoardMessageSummary(rec, Boolean(data.bodyTruncatedById[rec.id]))),
      links: data.links.map(toBoardLinkView),
      requestedBeforeCursor: params.beforeCursor ?? null,
      nextBeforeCursor: data.nextBeforeCursor,
      hasMore: data.hasMore,
      totalAuthorizedCount: data.totalAuthorizedCount,
      ...(liveQueue ? { liveQueue } : {}),
      ...(data.disconnectPreviewByPair ? { disconnectPreviewByPair: data.disconnectPreviewByPair } : {}),
    };
  }

  async function syncBoardDelta(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
    afterSeq: number;
    accountScopeId?: string;
    hostInstanceId?: string;
    dbInstanceId?: string;
    syncEpoch?: number;
    teamCreatedAt?: number;
    boardEpoch?: number;
    channelKind?: OrcaTeamMessageChannelKind;
    cursorChannelKind?: OrcaTeamMessageChannelKind | null;
    limit?: number;
    summaryMaxChars?: number;
    includeLinks?: boolean;
  }): Promise<OrcaBoardDeltaResponse | OrcaBoardErrorResponse> {
    const auth = await authorizeBoardCaller(params);
    if (!auth.ok) return auth;
    const currentAccountScopeId = resolveAccountScopeId();
    const requestedChannelKind = params.channelKind ?? null;
    let scopeResetReason:
      | 'account_scope_changed'
      | 'host_instance_changed'
      | 'sync_epoch_changed'
      | 'channel_scope_changed'
      | undefined;
    if (params.accountScopeId !== undefined && params.accountScopeId !== currentAccountScopeId) {
      scopeResetReason = 'account_scope_changed';
    } else if (params.hostInstanceId !== undefined && params.hostInstanceId !== hostInstanceId) {
      scopeResetReason = 'host_instance_changed';
    } else if (params.syncEpoch !== undefined && params.syncEpoch !== syncEpoch) {
      scopeResetReason = 'sync_epoch_changed';
    } else if (
      params.cursorChannelKind !== undefined
      && (params.cursorChannelKind ?? null) !== requestedChannelKind
    ) {
      scopeResetReason = 'channel_scope_changed';
    }
    if (scopeResetReason) {
      const probe = await deps.store.listBoardDelta({
        teamId: params.teamId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        afterSeq: -1,
        includeLinks: false,
      });
      if (!probe.ok) {
        return { ok: false, errorCode: probe.errorCode, message: probe.message };
      }
      return {
        ok: true,
        resetRequired: true,
        resetReason: scopeResetReason,
        cursor: {
          accountScopeId: currentAccountScopeId,
          hostInstanceId,
          dbInstanceId: probe.data.dbInstanceId,
          syncEpoch,
          teamId: probe.data.teamId,
          teamCreatedAt: probe.data.teamCreatedAt,
          callerSessionId: params.callerSessionId,
          callerRole: params.callerRole,
          channelKind: requestedChannelKind,
          boardEpoch: probe.data.boardEpoch,
          afterSeq: probe.data.latestSeq,
        },
        teamStatus: probe.data.teamStatus,
        changes: [],
        links: null,
        hasMore: false,
        totalAuthorizedCount: 0,
      };
    }

    const delta = await deps.store.listBoardDelta({
      teamId: params.teamId,
      callerSessionId: params.callerSessionId,
      callerRole: params.callerRole,
      afterSeq: params.afterSeq,
      ...(params.channelKind ? { channelKind: params.channelKind } : {}),
      ...(params.boardEpoch !== undefined ? { expectedBoardEpoch: params.boardEpoch } : {}),
      ...(params.dbInstanceId !== undefined ? { expectedDbInstanceId: params.dbInstanceId } : {}),
      ...(params.teamCreatedAt !== undefined ? { expectedTeamCreatedAt: params.teamCreatedAt } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.summaryMaxChars !== undefined ? { summaryMaxChars: params.summaryMaxChars } : {}),
      ...(params.includeLinks !== undefined ? { includeLinks: params.includeLinks } : {}),
    });
    if (!delta.ok) {
      return { ok: false, errorCode: delta.errorCode, message: delta.message };
    }
    const data = delta.data;
    return {
      ok: true,
      resetRequired: data.resetRequired,
      ...(data.resetReason ? { resetReason: data.resetReason } : {}),
      cursor: {
        accountScopeId: currentAccountScopeId,
        hostInstanceId,
        dbInstanceId: data.dbInstanceId,
        syncEpoch,
        teamId: data.teamId,
        teamCreatedAt: data.teamCreatedAt,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        channelKind: requestedChannelKind,
        boardEpoch: data.boardEpoch,
        afterSeq: data.nextAfterSeq,
      },
      teamStatus: data.teamStatus,
      changes: data.changes.map((rec) => toBoardMessageSummary(rec, Boolean(data.bodyTruncatedById[rec.id]))),
      links: data.resetRequired || params.includeLinks === false ? null : data.links.map(toBoardLinkView),
      hasMore: data.hasMore,
      totalAuthorizedCount: data.totalAuthorizedCount,
    };
  }

  async function getBoardLiveQueueState(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
  }): Promise<OrcaBoardLiveQueueResponse | OrcaBoardErrorResponse> {
    const auth = await authorizeBoardCaller(params);
    if (!auth.ok) return auth;
    const liveQueue = await buildLiveQueueOverlay(auth.roster, params.callerRole, params.callerSessionId);
    return { ok: true, liveQueue };
  }

  async function getBoardMessageDetail(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
  }): Promise<OrcaBoardMessageDetailResponse | OrcaBoardErrorResponse> {
    const auth = await authorizeBoardCaller(params);
    if (!auth.ok) return auth;
    const res = await deps.store.getMessageById({
      teamId: params.teamId,
      messageId: params.messageId,
      callerSessionId: params.callerSessionId,
      callerRole: params.callerRole,
    });
    if (!res.ok) {
      return { ok: false, errorCode: res.errorCode, message: res.message };
    }
    const msg = res.message;
    if (!msg) {
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Team message not found' };
    }
    const invalidated = isInvalidatedPeerMessageStatus(msg.deliveryStatus);
    const { summary, truncated } = invalidated
      ? { summary: '', truncated: false }
      : formatBoardSummary(msg.body, 280);
    const adoptedMessages: OrcaBoardMessageSummary[] = [];
    const corrections: OrcaBoardMessageSummary[] = [];
    const canViewRecord = (candidate: OrcaTeamMessageRecord): boolean =>
      params.callerRole === 'lead'
      || candidate.senderSessionId === params.callerSessionId
      || candidate.recipientSessionId === params.callerSessionId;

    if (msg.channelKind === 'lead_report') {
      const adoption = await deps.store.getLeadReportByReportId({
        teamId: params.teamId,
        reportId: msg.requestId,
        reporterSessionId: msg.senderSessionId,
      });
      for (const adopted of adoption.adoptedMessages) {
        if (!canViewRecord(adopted)) continue;
        const formatted = isInvalidatedPeerMessageStatus(adopted.deliveryStatus)
          ? { summary: '', truncated: false }
          : formatBoardSummary(adopted.body, 280);
        adoptedMessages.push(toBoardMessageSummary({ ...adopted, body: formatted.summary }, formatted.truncated));
      }
      const seenCorrectionIds = new Set<string>();
      for (const list of Object.values(adoption.correctionsByAdoptedId)) {
        for (const corr of list) {
          if (seenCorrectionIds.has(corr.id) || !canViewRecord(corr)) continue;
          seenCorrectionIds.add(corr.id);
          const formatted = isInvalidatedPeerMessageStatus(corr.deliveryStatus)
            ? { summary: '', truncated: false }
            : formatBoardSummary(corr.body, 280);
          corrections.push(toBoardMessageSummary({ ...corr, body: formatted.summary }, formatted.truncated));
        }
      }
    } else {
      if (msg.adoptedMessageIds.length > 0) {
        const adoptedRows = await deps.store.getMessagesByIds({
          teamId: params.teamId,
          messageIds: msg.adoptedMessageIds,
          includeBody: true,
        });
        for (const adopted of adoptedRows) {
          if (!msg.adoptedMessageIds.includes(adopted.id) || !canViewRecord(adopted)) continue;
          const formatted = isInvalidatedPeerMessageStatus(adopted.deliveryStatus)
            ? { summary: '', truncated: false }
            : formatBoardSummary(adopted.body, 280);
          adoptedMessages.push(toBoardMessageSummary({ ...adopted, body: formatted.summary }, formatted.truncated));
        }
      }
      if (msg.channelKind === 'peer' && deps.store.listDirectPeerCorrections) {
        const direct = await deps.store.listDirectPeerCorrections({
          teamId: params.teamId,
          targetMessageId: msg.id,
          callerSessionId: params.callerSessionId,
          callerRole: params.callerRole,
          summaryMaxChars: 280,
        });
        const seenCorrectionIds = new Set<string>();
        for (const corr of direct.messages) {
          if (
            seenCorrectionIds.has(corr.id)
            || corr.teamId !== params.teamId
            || corr.channelKind !== 'peer'
            || corr.messageKind !== 'correction'
            || corr.correctsMessageId !== msg.id
            || !canViewRecord(corr)
          ) {
            continue;
          }
          seenCorrectionIds.add(corr.id);
          corrections.push(
            toBoardMessageSummary(corr, Boolean(direct.bodyTruncatedById[corr.id])),
          );
        }
      }
    }
    return {
      ok: true,
      message: {
        ...toBoardMessageSummary({ ...msg, body: summary }, truncated),
        body: invalidated ? '' : msg.body,
      },
      adoptedMessages,
      corrections,
    };
  }

  async function listAuthorizedPendingReportReviews(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: OrcaBoardCallerRole;
  }): Promise<OrcaBoardPendingReviewsResponse | OrcaBoardErrorResponse> {
    const auth = await authorizeBoardCaller(params);
    if (!auth.ok) return auth;
    const raw = await listPendingReportReviews({ teamId: params.teamId });
    if (!raw.ok) {
      return { ok: false, errorCode: raw.errorCode ?? 'STORAGE_UNAVAILABLE', message: 'Unable to list pending report reviews' };
    }
    const filtered = params.callerRole === 'lead'
      ? raw.reviews
      : raw.reviews.filter((item) => item.report.senderSessionId === params.callerSessionId);
    const reviews: OrcaBoardPendingReviewItem[] = filtered.map((item) => {
      const reportSummary = isInvalidatedPeerMessageStatus(item.report.deliveryStatus)
        ? { summary: '', truncated: false }
        : formatBoardSummary(item.report.body, 280);
      const receiptsByCorrectionId: Record<string, OrcaBoardReviewNoticePairSummary> = {};
      for (const [corrId, pair] of Object.entries(item.receiptsByCorrectionId ?? {})) {
        receiptsByCorrectionId[corrId] = {
          lead: {
            clientId: pair.lead.clientId,
            targetSessionId: pair.lead.targetSessionId,
            state: pair.lead.state,
            errorCode: pair.lead.errorCode,
            updatedAt: pair.lead.updatedAt,
          },
          reporter: {
            clientId: pair.reporter.clientId,
            targetSessionId: pair.reporter.targetSessionId,
            state: pair.reporter.state,
            errorCode: pair.reporter.errorCode,
            updatedAt: pair.reporter.updatedAt,
          },
        };
      }
      return {
        report: toBoardMessageSummary({ ...item.report, body: reportSummary.summary }, reportSummary.truncated),
        pendingCorrections: item.pendingCorrections.map((corr) => {
          const formatted = isInvalidatedPeerMessageStatus(corr.deliveryStatus)
            ? { summary: '', truncated: false }
            : formatBoardSummary(corr.body, 280);
          return toBoardMessageSummary({ ...corr, body: formatted.summary }, formatted.truncated);
        }),
        resolvedByReportId: item.resolvedByReportId,
        receiptsByCorrectionId,
      };
    });
    return { ok: true, reviews };
  }

  async function notifyQueueSessionChanged(sessionId: string): Promise<void> {
    if (!checkEnabled() || !sessionId) return;
    const ctx = await deps.resolveTeamContext(sessionId).catch(() => null);
    if (!ctx) return;
    emitBoardChanged({
      kind: 'queue_changed',
      teamId: ctx.teamId,
      sessionId,
    });
  }

  async function notifyPeerCollabEnabledChanged(
    enabled: boolean,
    assertWrite?: () => void,
  ): Promise<{
    enabled: boolean;
    syncEpoch: number;
    recoveredTeams: string[];
    disabledTeams: string[];
  }> {
    const run = async (): Promise<{
      enabled: boolean;
      syncEpoch: number;
      recoveredTeams: string[];
      disabledTeams: string[];
    }> => {
      let writeAdmissionRejected = false;
      const checkWriteAdmission = assertWrite
        ? () => {
            try {
              assertWrite();
            } catch (err) {
              writeAdmissionRejected = true;
              throw err;
            }
          }
        : undefined;
      checkWriteAdmission?.();
      if (disposed || deps.isActiveContext?.() === false) {
        return { enabled: false, syncEpoch, recoveredTeams: [], disabledTeams: [] };
      }
      syncEpoch += 1;
      const currentEpoch = syncEpoch;
      if (!enabled) {
        clearBackgroundConvergenceTimer();
        const settingsState = readDisableEpochState();
        const disabledTeams: string[] = [];
        try {
          if (!settingsState.ok) {
            throw new Error(`Orca peer collaboration settings unavailable (${settingsState.readStatus})`);
          }
          const teamIds = await deps.store.listActivePeerCollabTeams();
          let firstError: unknown = null;
          for (const teamId of teamIds) {
            if (disposed || deps.isActiveContext?.() === false) break;
            checkWriteAdmission?.();
            try {
              await handlePeerCollabHotDisabled({
                teamId,
                ...(settingsState.disableEpoch > 0 ? { advanceDisableEpoch: settingsState.disableEpoch } : {}),
                ...(checkWriteAdmission ? { assertWrite: checkWriteAdmission } : {}),
              });
              disabledTeams.push(teamId);
            } catch (err) {
              if (writeAdmissionRejected) {
                throw err;
              }
              checkWriteAdmission?.();
              if (firstError === null) firstError = err;
            }
          }
          if (firstError !== null) {
            throw firstError;
          }
        } catch (err) {
          if (!writeAdmissionRejected && !disposed && deps.isActiveContext?.() !== false) {
            emitBoardChanged({ kind: 'disabled', teamId: null });
          }
          throw err;
        }
        if (!disposed && deps.isActiveContext?.() !== false) {
          emitBoardChanged({ kind: 'disabled', teamId: null });
        }
        return { enabled: false, syncEpoch: currentEpoch, recoveredTeams: [], disabledTeams };
      }
      await reconcileMissedDisableOnTakeover({
        strict: true,
        ...(checkWriteAdmission ? { assertWrite: checkWriteAdmission } : {}),
      });
      checkWriteAdmission?.();
      if (!checkEnabled()) {
        return { enabled: false, syncEpoch: currentEpoch, recoveredTeams: [], disabledTeams: [] };
      }
      const recovery = await recoverPeerCollabOnStartup(
        checkWriteAdmission ? { assertWrite: checkWriteAdmission } : undefined,
      );
      checkWriteAdmission?.();
      if (!disposed && deps.isActiveContext?.() !== false && checkEnabled()) {
        emitBoardChanged({ kind: 'enabled', teamId: null });
      }
      return {
        enabled: true,
        syncEpoch: currentEpoch,
        recoveredTeams: recovery.teamIds,
        disabledTeams: [],
      };
    };
    const next = toggleChain.catch(() => undefined).then(() => run());
    toggleChain = next.catch(() => undefined);
    return next;
  }

  return {
    isEnabled: checkEnabled,
    setTeamLinks,
    listTeamLinks,
    sendPeerMessage,
    recordLeadReportAdoption,
    getLeadReportAdoption,
    getPeerQueueStatus,
    editPeerQueuedMessage,
    cancelPeerQueuedMessage,
    mergePeerQueuedMessages,
    verifyRestoredPeerQueueItems,
    validatePeerDequeue,
    confirmPeerMessageDelivered,
    markPeerMessageUncertain,
    reclaimUnconsumedPeerSteer,
    reconcileUndispatchedPeerMessage,
    reconcileDiscardedPeerMessage,
    reconcileDiscardedReviewNotice,
    flushPendingVoidNotices,
    handleWorkerArchivedOrRemoved,
    listTeamMessages,
    getTeamMessageDetail,
    listPendingReportReviews,
    flushPendingReviewNotices,
    resolveTurnLeadAssignments,
    evaluateWorkerTurnPeerState,
    recordLeadAssignmentSettlement,
    getLeadAssignmentReportCoverage,
    recoverPeerCollabOnStartup,
    reconcileMissedDisableOnTakeover,
    handlePeerCollabHotDisabled,
    authorizeSessionQueueRead,
    authorizeOrdinarySessionSend,
    getBoardIdentity,
    getBoardSnapshot,
    syncBoardDelta,
    getBoardLiveQueueState,
    getBoardMessageDetail,
    listAuthorizedPendingReportReviews,
    notifyQueueSessionChanged,
    notifyPeerCollabEnabledChanged,
    resetTransientState,
    dispose,
  };
}

export function createDbOrcaTeamResolvers(options?: {
  supportsPeerCollab?: (worker: { sessionId: string; isRemote: boolean }) => boolean;
}): Pick<OrcaPeerCollabHubDeps, 'resolveTeamContext' | 'resolveTeamById'> {
  const checkSupport = options?.supportsPeerCollab ?? (({ isRemote }) => !isRemote);
  return {
    resolveTeamContext: async (sessionId: string): Promise<OrcaPeerTeamMemberContext | null> => {
      const workerTeam = await getTeamByWorkerSession(sessionId).catch(() => null);
      if (workerTeam) {
        const workers = await listWorkersByTeamIncludingArchived(workerTeam.id).catch(() => null);
        if (!workers) return null;
        const worker = workers.find((w) => w.sessionId === sessionId);
        if (!worker) {
          return {
            teamId: workerTeam.id,
            teamStatus: workerTeam.status,
            leadSessionId: workerTeam.leadSessionId,
            role: 'worker',
            workerStatus: 'deleted',
            archived: true,
            isRemote: false,
            supportsPeerCollab: false,
          };
        }
        const isRemote = Boolean(worker.executionDevice);
        const archived = worker.archived === true;
        return {
          teamId: workerTeam.id,
          teamStatus: workerTeam.status,
          leadSessionId: workerTeam.leadSessionId,
          role: 'worker',
          workerId: worker.id,
          workerLabel: worker.label ?? worker.role ?? worker.sessionId,
          workerStatus: archived ? 'archived' : worker.status,
          archived,
          isRemote,
          supportsPeerCollab: checkSupport({ sessionId, isRemote }),
        };
      }
      const leadTeam = await getActiveTeamByLead(sessionId).catch(() => null);
      if (leadTeam) {
        return {
          teamId: leadTeam.id,
          teamStatus: leadTeam.status,
          leadSessionId: leadTeam.leadSessionId,
          role: 'lead',
          isRemote: false,
          supportsPeerCollab: true,
        };
      }
      return null;
    },
    resolveTeamById: async (teamId: string): Promise<OrcaPeerTeamRoster | null> => {
      const team = await getTeamById(teamId).catch(() => null);
      if (!team) return null;
      const workers = await listWorkersByTeamIncludingArchived(team.id).catch(() => null);
      if (!workers) return null;
      return {
        teamId: team.id,
        leadSessionId: team.leadSessionId,
        status: team.status,
        workers: workers.map((worker) => {
          const isRemote = Boolean(worker.executionDevice);
          const archived = worker.archived === true;
          return {
            workerId: worker.id,
            sessionId: worker.sessionId,
            label: worker.label ?? worker.role ?? worker.sessionId,
            status: archived ? 'archived' : worker.status,
            archived,
            isRemote,
            supportsPeerCollab: checkSupport({ sessionId: worker.sessionId, isRemote }),
          };
        }),
      };
    },
  };
}
