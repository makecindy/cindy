import { randomUUID } from 'node:crypto';
import { getDbClient } from './client/current.js';
import type {
  OrcaBoardDeltaTxData,
  OrcaBoardPageCursor,
  OrcaBoardResetReason,
  OrcaBoardSnapshotPageTxData,
  OrcaLeadAssignmentReportCoverage,
  OrcaLeadAssignmentSettlementState,
  OrcaLinkExpectedState,
  OrcaLinkPreconditionConflict,
  OrcaPairDisconnectPreview,
  OrcaPeerCollabTxArgs,
  OrcaPeerCollabTxResult,
  OrcaReviewNoticeDeliveryState,
  OrcaReviewNoticePairReceipts,
  OrcaReviewNoticeRecipientRole,
  OrcaReviewNoticeStoredReceipt,
  OrcaTeamLinkDecisionSource,
  OrcaTeamLinkRecord,
  OrcaTeamMessageChannelKind,
  OrcaTeamMessageDeliveryMode,
  OrcaTeamMessageRecord,
} from './worker/opHandlers/orcaPeerCollabTx.js';

export type {
  OrcaBoardDeltaTxData,
  OrcaBoardPageCursor,
  OrcaBoardResetReason,
  OrcaBoardSnapshotPageTxData,
  OrcaLeadAssignmentReportCoverage,
  OrcaLeadAssignmentSettlementState,
  OrcaLinkExpectedState,
  OrcaLinkPreconditionConflict,
  OrcaPairDisconnectPreview,
  OrcaPeerCollabTxArgs,
  OrcaPeerCollabTxResult,
  OrcaReviewNoticeDeliveryState,
  OrcaReviewNoticePairReceipts,
  OrcaReviewNoticeRecipientRole,
  OrcaReviewNoticeStoredReceipt,
  OrcaTeamLinkDecisionSource,
  OrcaTeamLinkRecord,
  OrcaTeamMessageChannelKind,
  OrcaTeamMessageDeliveryMode,
  OrcaTeamMessageRecord,
};

export type OrcaPeerCollabTxRunner = (args: OrcaPeerCollabTxArgs) => Promise<OrcaPeerCollabTxResult>;

const ORCA_TX_MAX_CHANGE_SEQ = Symbol('orcaPeerCollabTxMaxChangeSeq');

function attachTxMaxChangeSeq<T extends object>(
  value: T,
  txMaxChangeSeqByTeam: Record<string, number> | undefined,
): T {
  if (txMaxChangeSeqByTeam && Object.keys(txMaxChangeSeqByTeam).length > 0) {
    Object.defineProperty(value, ORCA_TX_MAX_CHANGE_SEQ, {
      value: txMaxChangeSeqByTeam,
      enumerable: false,
      configurable: true,
    });
  }
  return value;
}

export function readOrcaTxMaxChangeSeqByTeam(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const direct = (value as { txMaxChangeSeqByTeam?: unknown }).txMaxChangeSeqByTeam;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct as Record<string, number>;
  }
  const sym = (value as Record<symbol, unknown>)[ORCA_TX_MAX_CHANGE_SEQ];
  if (sym && typeof sym === 'object' && !Array.isArray(sym)) {
    return sym as Record<string, number>;
  }
  return undefined;
}

export function createOrcaTeamLinkId(): string {
  return `otl_${randomUUID().replace(/-/g, '')}`;
}

export function createOrcaTeamMessageId(): string {
  return `otm_${randomUUID().replace(/-/g, '')}`;
}

function defaultRunTx(args: OrcaPeerCollabTxArgs): Promise<OrcaPeerCollabTxResult> {
  return getDbClient().tx('orcaPeerCollab.tx', args);
}

export interface OrcaPeerCollabStore {
  setLinksBatch(params: {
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
    excludeMessageIds?: string[];
    confirmedQueuedMessageIds?: string[];
    restoredQueueSessionIds?: string[];
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  listLinks(params: {
    teamId: string;
    memberSessionId?: string;
    activeOnly?: boolean;
  }): Promise<OrcaTeamLinkRecord[]>;
  getLink(params: {
    teamId: string;
    memberASessionId: string;
    memberBSessionId: string;
  }): Promise<OrcaTeamLinkRecord | null>;
  reservePeerMessage(params: {
    id?: string;
    teamId: string;
    senderSessionId: string;
    recipientSessionId: string;
    requestId: string;
    messageKind: 'request' | 'notice' | 'reply' | 'correction';
    expectsReply: boolean;
    replyToMessageIds?: string[];
    correctsMessageId?: string;
    assignmentId?: string | null;
    initialAssignmentSettlement?: OrcaLeadAssignmentSettlementState;
    initialAssignmentReportCoverage?: OrcaLeadAssignmentReportCoverage;
    body: string;
    deliveryMode: OrcaTeamMessageDeliveryMode;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  recordLeadReportAdoption(params: {
    id?: string;
    teamId: string;
    reporterSessionId: string;
    leadSessionId: string;
    reportId: string;
    adoptedMessageIds: string[];
    correctsMessageId?: string;
    summary?: string;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  finalizeDelivery(params: {
    id: string;
    nextStatus: 'queued' | 'accepted' | 'delivered' | 'uncertain' | 'rejected';
    allowFromVoidedOrUncertain?: boolean;
    mergedMessageIds?: string[];
    errorCode?: string | null;
    errorMessage?: string | null;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  claimForDequeue(params: {
    teamId?: string;
    messageId: string;
    mergedMessageIds?: string[];
    mergedBody?: string;
    expectedLinkEpoch?: number;
    markAccepted?: boolean;
    allowReclaimedSteer?: boolean;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  reclaimUnconsumedSteer(params: {
    messageId: string;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  inspectPeerQueueItems(params: {
    messageIds: string[];
    voidStale?: boolean;
    now?: number;
  }): Promise<
    Array<{
      id: string;
      state: 'actionable' | 'voided' | 'settled' | 'uncertain' | 'missing';
      message: OrcaTeamMessageRecord | null;
      activeLinkEpoch: number | null;
    }>
  >;
  editMessage(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    body: string;
    expectedRevision?: number;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  cancelMessage(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  mergeMessages(params: {
    teamId: string;
    survivorMessageId: string;
    absorbedMessageIds: string[];
    callerSessionId: string;
    mergedBody: string;
    allowAlreadyMerged?: boolean;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  markVoidNotified(params: {
    messageIds: string[];
    now?: number;
  }): Promise<{ claimedIds: string[]; claimedMessages: OrcaTeamMessageRecord[] }>;
  listPendingVoidNotices(params?: {
    teamId?: string;
    limit?: number;
    afterCursor?: { createdAt: number; id: string };
  }): Promise<OrcaTeamMessageRecord[]>;
  markRemovedNotified(params: {
    messageIds: string[];
    now?: number;
  }): Promise<{ claimedIds: string[]; claimedMessages: OrcaTeamMessageRecord[] }>;
  listPendingRemovedNotices(params?: {
    teamId?: string;
    limit?: number;
    afterCursor?: { createdAt: number; id: string };
  }): Promise<OrcaTeamMessageRecord[]>;
  voidPendingForMember(params: {
    teamId: string;
    memberSessionId: string;
    reasonCode: string;
    reasonMessage: string;
    excludeMessageIds?: string[];
    confirmedQueuedMessageIds?: string[];
    now?: number;
  }): Promise<OrcaTeamMessageRecord[]>;
  voidIfLinkStale(params: {
    messageId: string;
    now?: number;
  }): Promise<OrcaTeamMessageRecord | null>;
  listMessages(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: 'lead' | 'worker';
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
    summaryMaxChars?: number;
  }): Promise<OrcaTeamMessageRecord[]>;
  recordReviewNoticeReceipt(params: {
    teamId: string;
    reportMessageId: string;
    correctionId: string;
    recipient: OrcaReviewNoticeRecipientRole;
    clientId: string;
    targetSessionId: string;
    state: Exclude<OrcaReviewNoticeDeliveryState, 'not_sent'>;
    errorCode?: string | null;
    allowResolveInFlight?: boolean;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  markPeerUserMessageConfirmed(params: {
    sessionId: string;
    clientId: string;
    actualClientId?: string;
  }): Promise<boolean>;
  hasConfirmedUserHandoff(params: {
    sessionId: string;
    clientId: string;
  }): Promise<{ ok: true; confirmed: boolean } | { ok: false }>;
  reconcileConfirmedPendingPeerMessages(params: {
    teamId: string;
    excludeClientIds?: string[];
    now?: number;
  }): Promise<OrcaTeamMessageRecord[]>;
  reconcileTombstonedPeerMessages(params: {
    teamId: string;
    messageIds?: string[];
    excludeClientIds?: string[];
    confirmedQueuedMessageIds?: string[];
    restoredQueueSessionIds?: string[];
    excludeRecipientSessionIds?: string[];
    now?: number;
  }): Promise<{ ok: true; messages: OrcaTeamMessageRecord[] } | { ok: false; errorCode: string; message: string }>;
  reconcilePendingPeerMessage(params: {
    messageId: string;
    coordinatorChecked?: boolean;
    coordinatorInQueue?: boolean;
    coordinatorRetryable?: boolean;
    coordinatorMergedIntoId?: string;
    coordinatorUncertain?: boolean;
    coordinatorRemoved?: boolean;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  getMessageById(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    callerRole: 'lead' | 'worker';
  }): Promise<OrcaPeerCollabTxResult>;
  getLeadReportByReportId(params: {
    teamId: string;
    reportId: string;
    reporterSessionId?: string;
  }): Promise<{
    report: OrcaTeamMessageRecord | null;
    adoptedMessages: OrcaTeamMessageRecord[];
    correctionsByAdoptedId: Record<string, OrcaTeamMessageRecord[]>;
  }>;
  listTeamPeerGraph(params: {
    teamId: string;
    mode?: 'full' | 'wait' | 'review';
    includeMessageIds?: string[];
    excludeNoticeClientIds?: string[];
  }): Promise<{
    links: OrcaTeamLinkRecord[];
    messages: OrcaTeamMessageRecord[];
    closedByNoticeQuestionIds?: string[];
    uncertainByNoticeQuestionIds?: string[];
  }>;
  getMessagesByIds(params: {
    teamId: string;
    messageIds: string[];
    includeBody?: boolean;
  }): Promise<OrcaTeamMessageRecord[]>;
  listActivePeerCollabTeams(): Promise<string[]>;
  listTeamsPendingDisableEpoch(params: {
    deviceDisableEpoch: number;
    includeAllActive?: boolean;
    teamId?: string;
  }): Promise<string[]>;
  advanceTeamDisableEpoch(params: {
    teamId: string;
    disableEpoch: number;
  }): Promise<void>;
  voidPendingForTeam(params: {
    teamId: string;
    reasonCode: string;
    reasonMessage: string;
    excludeMessageIds?: string[];
    confirmedQueuedMessageIds?: string[];
    advanceDisableEpoch?: number;
    now?: number;
  }): Promise<OrcaTeamMessageRecord[]>;
  recordLeadAssignmentSettlement?(params: {
    teamId: string;
    senderSessionId: string;
    assignmentId: string;
    settlement?: OrcaLeadAssignmentSettlementState | null;
    onlyIfCurrent?: OrcaLeadAssignmentSettlementState;
    reportCoverage?: OrcaLeadAssignmentReportCoverage;
    removeQueuedReportIds?: string[];
  }): Promise<OrcaLeadAssignmentSettlementState | null>;
  getLeadAssignmentSettlements?(params: {
    teamId: string;
    senderSessionId: string;
    assignmentIds: string[];
  }): Promise<Record<string, OrcaLeadAssignmentSettlementState>>;
  getLeadAssignmentReportCoverage?(params: {
    teamId: string;
    senderSessionId: string;
    assignmentIds?: string[];
  }): Promise<Record<string, OrcaLeadAssignmentReportCoverage>>;
  getBoardSnapshotPage(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: 'lead' | 'worker';
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
    beforeCursor?: OrcaBoardPageCursor;
    summaryMaxChars?: number;
    includeLinks?: boolean;
    includeDisconnectPreview?: boolean;
    disconnectPreviewPairKeys?: string[];
    excludeMessageIds?: string[];
    confirmedQueuedMessageIds?: string[];
    restoredQueueSessionIds?: string[];
    unavailableQueueSessionIds?: string[];
    checkedQueueSessionIds?: string[];
  }): Promise<{ ok: true; data: OrcaBoardSnapshotPageTxData } | { ok: false; errorCode: string; message: string }>;
  listBoardDelta(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: 'lead' | 'worker';
    channelKind?: OrcaTeamMessageChannelKind;
    afterSeq: number;
    expectedBoardEpoch?: number;
    expectedDbInstanceId?: string;
    expectedTeamCreatedAt?: number;
    limit?: number;
    summaryMaxChars?: number;
    includeLinks?: boolean;
  }): Promise<{ ok: true; data: OrcaBoardDeltaTxData } | { ok: false; errorCode: string; message: string }>;
  listDirectPeerCorrections?(params: {
    teamId: string;
    targetMessageId: string;
    callerSessionId: string;
    callerRole: 'lead' | 'worker';
    summaryMaxChars?: number;
  }): Promise<{ messages: OrcaTeamMessageRecord[]; bodyTruncatedById: Record<string, boolean> }>;
}

export function createOrcaPeerCollabStore(
  runTx: OrcaPeerCollabTxRunner = defaultRunTx,
): OrcaPeerCollabStore {
  return {
    setLinksBatch: (params) =>
      runTx({
        action: 'setLinksBatch',
        teamId: params.teamId,
        actor: params.actor,
        now: params.now ?? Date.now(),
        changes: params.changes.map((c) => ({
          id: createOrcaTeamLinkId(),
          memberASessionId: c.memberASessionId,
          memberBSessionId: c.memberBSessionId,
          action: c.action,
          ...(c.expectedLink !== undefined ? { expectedLink: c.expectedLink } : {}),
          ...(c.expectedVoidableMessageIds !== undefined
            ? { expectedVoidableMessageIds: c.expectedVoidableMessageIds }
            : {}),
          ...(c.expectedUncertainMessageIds !== undefined
            ? { expectedUncertainMessageIds: c.expectedUncertainMessageIds }
            : {}),
        })),
        ...(params.excludeMessageIds?.length ? { excludeMessageIds: params.excludeMessageIds } : {}),
        ...(params.confirmedQueuedMessageIds?.length
          ? { confirmedQueuedMessageIds: params.confirmedQueuedMessageIds }
          : {}),
        ...(params.restoredQueueSessionIds !== undefined
          ? { restoredQueueSessionIds: params.restoredQueueSessionIds }
          : {}),
      }),
    listLinks: async (params) => {
      const res = await runTx({
        action: 'listLinks',
        teamId: params.teamId,
        ...(params.memberSessionId ? { memberSessionId: params.memberSessionId } : {}),
        ...(params.activeOnly ? { activeOnly: true } : {}),
      });
      return res.ok && res.links ? res.links : [];
    },
    getLink: async (params) => {
      const res = await runTx({
        action: 'getLink',
        teamId: params.teamId,
        memberASessionId: params.memberASessionId,
        memberBSessionId: params.memberBSessionId,
      });
      return res.ok ? (res.link ?? null) : null;
    },
    reservePeerMessage: (params) =>
      runTx({
        action: 'reservePeerMessage',
        id: params.id ?? createOrcaTeamMessageId(),
        teamId: params.teamId,
        senderSessionId: params.senderSessionId,
        recipientSessionId: params.recipientSessionId,
        requestId: params.requestId,
        messageKind: params.messageKind,
        expectsReply: params.expectsReply,
        ...(params.replyToMessageIds?.length ? { replyToMessageIds: params.replyToMessageIds } : {}),
        ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
        ...(params.assignmentId !== undefined ? { assignmentId: params.assignmentId } : {}),
        ...(params.initialAssignmentSettlement
          ? { initialAssignmentSettlement: params.initialAssignmentSettlement }
          : {}),
        ...(params.initialAssignmentReportCoverage
          ? { initialAssignmentReportCoverage: params.initialAssignmentReportCoverage }
          : {}),
        body: params.body,
        deliveryMode: params.deliveryMode,
        now: params.now ?? Date.now(),
      }),
    recordLeadReportAdoption: (params) =>
      runTx({
        action: 'recordLeadReportAdoption',
        id: params.id ?? createOrcaTeamMessageId(),
        teamId: params.teamId,
        reporterSessionId: params.reporterSessionId,
        leadSessionId: params.leadSessionId,
        reportId: params.reportId,
        adoptedMessageIds: params.adoptedMessageIds,
        ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        now: params.now ?? Date.now(),
      }),
    finalizeDelivery: (params) =>
      runTx({
        action: 'finalizeDelivery',
        id: params.id,
        nextStatus: params.nextStatus,
        ...(params.allowFromVoidedOrUncertain ? { allowFromVoidedOrUncertain: true } : {}),
        ...(params.mergedMessageIds?.length ? { mergedMessageIds: params.mergedMessageIds } : {}),
        ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
        ...(params.errorMessage !== undefined ? { errorMessage: params.errorMessage } : {}),
        now: params.now ?? Date.now(),
      }),
    claimForDequeue: (params) =>
      runTx({
        action: 'claimForDequeue',
        ...(params.teamId ? { teamId: params.teamId } : {}),
        messageId: params.messageId,
        ...(params.mergedMessageIds?.length ? { mergedMessageIds: params.mergedMessageIds } : {}),
        ...(params.mergedBody !== undefined ? { mergedBody: params.mergedBody } : {}),
        ...(params.expectedLinkEpoch !== undefined ? { expectedLinkEpoch: params.expectedLinkEpoch } : {}),
        ...(params.markAccepted !== undefined ? { markAccepted: params.markAccepted } : {}),
        ...(params.allowReclaimedSteer ? { allowReclaimedSteer: true } : {}),
        now: params.now ?? Date.now(),
      }),
    reclaimUnconsumedSteer: (params) =>
      runTx({
        action: 'reclaimUnconsumedSteer',
        messageId: params.messageId,
        now: params.now ?? Date.now(),
      }),
    inspectPeerQueueItems: async (params) => {
      const res = await runTx({
        action: 'inspectPeerQueueItems',
        messageIds: params.messageIds,
        ...(params.voidStale ? { voidStale: true } : {}),
        now: params.now ?? Date.now(),
      });
      return attachTxMaxChangeSeq(res.ok && res.items ? res.items : [], res.txMaxChangeSeqByTeam);
    },
    editMessage: (params) =>
      runTx({
        action: 'editMessage',
        teamId: params.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        body: params.body,
        ...(params.expectedRevision !== undefined ? { expectedRevision: params.expectedRevision } : {}),
        now: params.now ?? Date.now(),
      }),
    cancelMessage: (params) =>
      runTx({
        action: 'cancelMessage',
        teamId: params.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        now: params.now ?? Date.now(),
      }),
    mergeMessages: (params) =>
      runTx({
        action: 'mergeMessages',
        teamId: params.teamId,
        survivorMessageId: params.survivorMessageId,
        absorbedMessageIds: params.absorbedMessageIds,
        callerSessionId: params.callerSessionId,
        mergedBody: params.mergedBody,
        ...(params.allowAlreadyMerged ? { allowAlreadyMerged: true } : {}),
        now: params.now ?? Date.now(),
      }),
    markVoidNotified: async (params) => {
      const res = await runTx({
        action: 'markVoidNotified',
        messageIds: params.messageIds,
        now: params.now ?? Date.now(),
      });
      return attachTxMaxChangeSeq(
        res.ok
          ? { claimedIds: res.claimedIds ?? [], claimedMessages: res.claimedMessages ?? [] }
          : { claimedIds: [], claimedMessages: [] },
        res.txMaxChangeSeqByTeam,
      );
    },
    listPendingVoidNotices: async (params) => {
      const res = await runTx({
        action: 'listPendingVoidNotices',
        ...(params?.teamId ? { teamId: params.teamId } : {}),
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.afterCursor ? { afterCursor: params.afterCursor } : {}),
      });
      return res.ok && res.messages ? res.messages : [];
    },
    markRemovedNotified: async (params) => {
      const res = await runTx({
        action: 'markRemovedNotified',
        messageIds: params.messageIds,
        now: params.now ?? Date.now(),
      });
      return attachTxMaxChangeSeq(
        res.ok
          ? { claimedIds: res.claimedIds ?? [], claimedMessages: res.claimedMessages ?? [] }
          : { claimedIds: [], claimedMessages: [] },
        res.txMaxChangeSeqByTeam,
      );
    },
    listPendingRemovedNotices: async (params) => {
      const res = await runTx({
        action: 'listPendingRemovedNotices',
        ...(params?.teamId ? { teamId: params.teamId } : {}),
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.afterCursor ? { afterCursor: params.afterCursor } : {}),
      });
      return res.ok && res.messages ? res.messages : [];
    },
    voidPendingForMember: async (params) => {
      const res = await runTx({
        action: 'voidPendingForMember',
        teamId: params.teamId,
        memberSessionId: params.memberSessionId,
        reasonCode: params.reasonCode,
        reasonMessage: params.reasonMessage,
        ...(params.excludeMessageIds?.length ? { excludeMessageIds: params.excludeMessageIds } : {}),
        ...(params.confirmedQueuedMessageIds?.length
          ? { confirmedQueuedMessageIds: params.confirmedQueuedMessageIds }
          : {}),
        now: params.now ?? Date.now(),
      });
      return attachTxMaxChangeSeq(res.ok && res.voidedMessages ? res.voidedMessages : [], res.txMaxChangeSeqByTeam);
    },
    voidIfLinkStale: async (params) => {
      const res = await runTx({
        action: 'voidIfLinkStale',
        messageId: params.messageId,
        now: params.now ?? Date.now(),
      });
      const rec = res.ok ? (res.message ?? null) : null;
      return rec ? attachTxMaxChangeSeq(rec, res.txMaxChangeSeqByTeam) : null;
    },
    listMessages: async (params) => {
      const res = await runTx({
        action: 'listMessages',
        teamId: params.teamId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        ...(params.channelKind ? { channelKind: params.channelKind } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.summaryMaxChars !== undefined ? { summaryMaxChars: params.summaryMaxChars } : {}),
      });
      return res.ok && res.messages ? res.messages : [];
    },
    recordReviewNoticeReceipt: (params) =>
      runTx({
        action: 'recordReviewNoticeReceipt',
        teamId: params.teamId,
        reportMessageId: params.reportMessageId,
        correctionId: params.correctionId,
        recipient: params.recipient,
        clientId: params.clientId,
        targetSessionId: params.targetSessionId,
        state: params.state,
        ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
        ...(params.allowResolveInFlight ? { allowResolveInFlight: true } : {}),
        now: params.now ?? Date.now(),
      }),
    markPeerUserMessageConfirmed: async (params) => {
      const res = await runTx({
        action: 'markPeerUserMessageConfirmed',
        sessionId: params.sessionId,
        clientId: params.clientId,
        ...(params.actualClientId ? { actualClientId: params.actualClientId } : {}),
      });
      return res.ok && res.updated === true;
    },
    hasConfirmedUserHandoff: async (params) => {
      const res = await runTx({
        action: 'hasConfirmedUserHandoff',
        sessionId: params.sessionId,
        clientId: params.clientId,
      });
      if (!res.ok) return { ok: false as const };
      return { ok: true as const, confirmed: res.updated === true };
    },
    reconcileConfirmedPendingPeerMessages: async (params) => {
      const res = await runTx({
        action: 'reconcileConfirmedPendingPeerMessages',
        teamId: params.teamId,
        ...(params.excludeClientIds?.length ? { excludeClientIds: params.excludeClientIds } : {}),
        now: params.now ?? Date.now(),
      });
      return attachTxMaxChangeSeq(res.ok && res.messages ? res.messages : [], res.txMaxChangeSeqByTeam);
    },
    reconcileTombstonedPeerMessages: async (params) => {
      const res = await runTx({
        action: 'reconcileTombstonedPeerMessages',
        teamId: params.teamId,
        ...(params.messageIds !== undefined ? { messageIds: params.messageIds } : {}),
        ...(params.excludeClientIds?.length ? { excludeClientIds: params.excludeClientIds } : {}),
        ...(params.confirmedQueuedMessageIds?.length
          ? { confirmedQueuedMessageIds: params.confirmedQueuedMessageIds }
          : {}),
        ...(params.restoredQueueSessionIds !== undefined
          ? { restoredQueueSessionIds: params.restoredQueueSessionIds }
          : {}),
        ...(params.excludeRecipientSessionIds?.length
          ? { excludeRecipientSessionIds: params.excludeRecipientSessionIds }
          : {}),
        now: params.now ?? Date.now(),
      });
      if (!res.ok) {
        return {
          ok: false as const,
          errorCode: res.errorCode ?? 'STORAGE_UNAVAILABLE',
          message: res.message ?? 'Failed to reconcile tombstoned peer messages',
        };
      }
      return attachTxMaxChangeSeq(
        { ok: true as const, messages: res.messages ?? [] },
        res.txMaxChangeSeqByTeam,
      );
    },
    reconcilePendingPeerMessage: (params) =>
      runTx({
        action: 'reconcilePendingPeerMessage',
        messageId: params.messageId,
        ...(params.coordinatorChecked ? { coordinatorChecked: true } : {}),
        ...(params.coordinatorInQueue ? { coordinatorInQueue: true } : {}),
        ...(params.coordinatorRetryable ? { coordinatorRetryable: true } : {}),
        ...(params.coordinatorMergedIntoId ? { coordinatorMergedIntoId: params.coordinatorMergedIntoId } : {}),
        ...(params.coordinatorUncertain ? { coordinatorUncertain: true } : {}),
        ...(params.coordinatorRemoved ? { coordinatorRemoved: true } : {}),
        now: params.now ?? Date.now(),
      }),
    getMessageById: (params) =>
      runTx({
        action: 'getMessageById',
        teamId: params.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
      }),
    getLeadReportByReportId: async (params) => {
      const res = await runTx({
        action: 'getLeadReportByReportId',
        teamId: params.teamId,
        reportId: params.reportId,
        ...(params.reporterSessionId ? { reporterSessionId: params.reporterSessionId } : {}),
      });
      return res.ok
        ? {
            report: res.message ?? null,
            adoptedMessages: res.adoptedMessages ?? [],
            correctionsByAdoptedId: res.correctionsByAdoptedId ?? {},
          }
        : { report: null, adoptedMessages: [], correctionsByAdoptedId: {} };
    },
    listTeamPeerGraph: async (params) => {
      const res = await runTx({
        action: 'listTeamPeerGraph',
        teamId: params.teamId,
        ...(params.mode ? { mode: params.mode } : {}),
        ...(params.includeMessageIds?.length ? { includeMessageIds: params.includeMessageIds } : {}),
        ...(params.excludeNoticeClientIds?.length ? { excludeNoticeClientIds: params.excludeNoticeClientIds } : {}),
      });
      return res.ok
        ? {
            links: res.links ?? [],
            messages: res.messages ?? [],
            ...(res.closedByNoticeQuestionIds ? { closedByNoticeQuestionIds: res.closedByNoticeQuestionIds } : {}),
            ...(res.uncertainByNoticeQuestionIds
              ? { uncertainByNoticeQuestionIds: res.uncertainByNoticeQuestionIds }
              : {}),
          }
        : { links: [], messages: [] };
    },
    getMessagesByIds: async (params) => {
      if (params.messageIds.length === 0) return [];
      const res = await runTx({
        action: 'getMessagesByIds',
        teamId: params.teamId,
        messageIds: params.messageIds,
        ...(params.includeBody ? { includeBody: true } : {}),
      });
      if (!res.ok || !Array.isArray(res.messages)) {
        throw new Error(
          res.ok
            ? 'Failed to read Orca peer messages by IDs'
            : (res.message || res.errorCode || 'Failed to read Orca peer messages by IDs'),
        );
      }
      return res.messages;
    },
    listActivePeerCollabTeams: async () => {
      const res = await runTx({ action: 'listActivePeerCollabTeams' });
      if (!res.ok || !Array.isArray(res.teamIds)) {
        throw new Error(
          res.ok
            ? 'Failed to list active Orca peer collaboration teams'
            : (res.message || res.errorCode || 'Failed to list active Orca peer collaboration teams'),
        );
      }
      return res.teamIds;
    },
    listTeamsPendingDisableEpoch: async (params) => {
      const res = await runTx({
        action: 'listTeamsPendingDisableEpoch',
        deviceDisableEpoch: params.deviceDisableEpoch,
        ...(params.includeAllActive ? { includeAllActive: true } : {}),
        ...(params.teamId ? { teamId: params.teamId } : {}),
      });
      if (!res.ok || !Array.isArray(res.teamIds)) {
        throw new Error(
          res.ok
            ? 'Failed to list Orca teams pending disable cleanup'
            : (res.message || res.errorCode || 'Failed to list Orca teams pending disable cleanup'),
        );
      }
      return res.teamIds;
    },
    advanceTeamDisableEpoch: async (params) => {
      const res = await runTx({
        action: 'advanceTeamDisableEpoch',
        teamId: params.teamId,
        disableEpoch: params.disableEpoch,
      });
      if (!res.ok) {
        throw new Error(res.message || res.errorCode || 'Failed to advance Orca team disable epoch');
      }
    },
    voidPendingForTeam: async (params) => {
      const res = await runTx({
        action: 'voidPendingForTeam',
        teamId: params.teamId,
        reasonCode: params.reasonCode,
        reasonMessage: params.reasonMessage,
        ...(params.excludeMessageIds?.length ? { excludeMessageIds: params.excludeMessageIds } : {}),
        ...(params.confirmedQueuedMessageIds?.length
          ? { confirmedQueuedMessageIds: params.confirmedQueuedMessageIds }
          : {}),
        ...(params.advanceDisableEpoch !== undefined ? { advanceDisableEpoch: params.advanceDisableEpoch } : {}),
        now: params.now ?? Date.now(),
      });
      if (!res.ok || !Array.isArray(res.voidedMessages)) {
        throw new Error(
          res.ok
            ? 'Failed to void pending Orca peer messages for team'
            : (res.message || res.errorCode || 'Failed to void pending Orca peer messages for team'),
        );
      }
      return attachTxMaxChangeSeq(res.voidedMessages, res.txMaxChangeSeqByTeam);
    },
    getBoardSnapshotPage: async (params) => {
      const res = await runTx({
        action: 'getBoardSnapshotPage',
        teamId: params.teamId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        ...(params.channelKind ? { channelKind: params.channelKind } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.beforeCursor ? { beforeCursor: params.beforeCursor } : {}),
        ...(params.summaryMaxChars !== undefined ? { summaryMaxChars: params.summaryMaxChars } : {}),
        ...(params.includeLinks !== undefined ? { includeLinks: params.includeLinks } : {}),
        ...(params.includeDisconnectPreview ? { includeDisconnectPreview: true } : {}),
        ...(params.disconnectPreviewPairKeys !== undefined
          ? { disconnectPreviewPairKeys: params.disconnectPreviewPairKeys }
          : {}),
        ...(params.excludeMessageIds?.length ? { excludeMessageIds: params.excludeMessageIds } : {}),
        ...(params.confirmedQueuedMessageIds?.length
          ? { confirmedQueuedMessageIds: params.confirmedQueuedMessageIds }
          : {}),
        ...(params.restoredQueueSessionIds !== undefined
          ? { restoredQueueSessionIds: params.restoredQueueSessionIds }
          : {}),
        ...(params.unavailableQueueSessionIds?.length
          ? { unavailableQueueSessionIds: params.unavailableQueueSessionIds }
          : {}),
        ...(params.checkedQueueSessionIds !== undefined
          ? { checkedQueueSessionIds: params.checkedQueueSessionIds }
          : {}),
      });
      if (!res.ok) {
        return { ok: false, errorCode: res.errorCode, message: res.message };
      }
      if (!res.boardSnapshot) {
        return { ok: false, errorCode: 'INTERNAL_ERROR', message: 'Missing board snapshot payload' };
      }
      return { ok: true, data: res.boardSnapshot };
    },
    listBoardDelta: async (params) => {
      const res = await runTx({
        action: 'listBoardDelta',
        teamId: params.teamId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        ...(params.channelKind ? { channelKind: params.channelKind } : {}),
        afterSeq: params.afterSeq,
        ...(params.expectedBoardEpoch !== undefined ? { expectedBoardEpoch: params.expectedBoardEpoch } : {}),
        ...(params.expectedDbInstanceId !== undefined ? { expectedDbInstanceId: params.expectedDbInstanceId } : {}),
        ...(params.expectedTeamCreatedAt !== undefined ? { expectedTeamCreatedAt: params.expectedTeamCreatedAt } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.summaryMaxChars !== undefined ? { summaryMaxChars: params.summaryMaxChars } : {}),
        ...(params.includeLinks !== undefined ? { includeLinks: params.includeLinks } : {}),
      });
      if (!res.ok) {
        return { ok: false, errorCode: res.errorCode, message: res.message };
      }
      if (!res.boardDelta) {
        return { ok: false, errorCode: 'INTERNAL_ERROR', message: 'Missing board delta payload' };
      }
      return { ok: true, data: res.boardDelta };
    },
    listDirectPeerCorrections: async (params) => {
      const res = await runTx({
        action: 'listDirectPeerCorrections',
        teamId: params.teamId,
        targetMessageId: params.targetMessageId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        ...(params.summaryMaxChars !== undefined ? { summaryMaxChars: params.summaryMaxChars } : {}),
      });
      if (!res.ok || !Array.isArray(res.messages)) {
        throw new Error(
          res.ok
            ? 'Failed to list direct Orca peer corrections'
            : (res.message || res.errorCode || 'Failed to list direct Orca peer corrections'),
        );
      }
      return {
        messages: res.messages,
        bodyTruncatedById: res.bodyTruncatedById ?? {},
      };
    },
    recordLeadAssignmentSettlement: async (params) => {
      const res = await runTx({
        action: 'recordLeadAssignmentSettlement',
        teamId: params.teamId,
        senderSessionId: params.senderSessionId,
        assignmentId: params.assignmentId,
        ...(params.settlement !== undefined ? { settlement: params.settlement } : {}),
        ...(params.onlyIfCurrent ? { onlyIfCurrent: params.onlyIfCurrent } : {}),
        ...(params.reportCoverage ? { reportCoverage: params.reportCoverage } : {}),
        ...(params.removeQueuedReportIds?.length
          ? { removeQueuedReportIds: params.removeQueuedReportIds }
          : {}),
      });
      if (!res.ok) {
        throw new Error(res.message || res.errorCode || 'Failed to persist lead assignment settlement');
      }
      return res.leadAssignmentSettlement ?? null;
    },
    getLeadAssignmentSettlements: async (params) => {
      if (params.assignmentIds.length === 0) return {};
      const res = await runTx({
        action: 'getLeadAssignmentSettlements',
        teamId: params.teamId,
        senderSessionId: params.senderSessionId,
        assignmentIds: params.assignmentIds,
      });
      if (!res.ok || !res.leadAssignmentSettlements) {
        throw new Error(
          res.ok
            ? 'Failed to read lead assignment settlements'
            : (res.message || res.errorCode || 'Failed to read lead assignment settlements'),
        );
      }
      return res.leadAssignmentSettlements;
    },
    getLeadAssignmentReportCoverage: async (params) => {
      if (params.assignmentIds && params.assignmentIds.length === 0) return {};
      const res = await runTx({
        action: 'getLeadAssignmentReportCoverage',
        teamId: params.teamId,
        senderSessionId: params.senderSessionId,
        ...(params.assignmentIds ? { assignmentIds: params.assignmentIds } : {}),
      });
      if (!res.ok || !res.leadAssignmentReportCoverages) {
        throw new Error(
          res.ok
            ? 'Failed to read lead assignment report coverage'
            : (res.message || res.errorCode || 'Failed to read lead assignment report coverage'),
        );
      }
      return res.leadAssignmentReportCoverages;
    },
  };
}
