import type Database from 'better-sqlite3';

export type OrcaBoardResetReason =
  | 'db_instance_changed'
  | 'team_recreated'
  | 'board_epoch_changed'
  | 'cursor_out_of_range';

export interface OrcaBoardPageCursor {
  createdAt: number;
  id: string;
}

export interface OrcaPairDisconnectPreview {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  voidableMessageIds: string[];
  uncertainMessageIds: string[];
  inFlightMessageIds: string[];
  unavailableReason?: 'QUEUE_EVIDENCE_UNAVAILABLE';
}

export interface OrcaLinkExpectedState {
  status: 'none' | 'active' | 'disconnected';
  linkEpoch: number;
  decisionSource?: OrcaTeamLinkDecisionSource | null;
}

export interface OrcaLinkPreconditionConflict {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  reason: 'link_changed' | 'disconnect_impact_changed';
  actualLink: {
    status: 'none' | 'active' | 'disconnected';
    linkEpoch: number;
    decisionSource: OrcaTeamLinkDecisionSource | null;
  };
  actualVoidableMessageIds: string[];
  actualUncertainMessageIds: string[];
  actualInFlightMessageIds: string[];
}

export interface OrcaBoardSnapshotPageTxData {
  dbInstanceId: string;
  teamId: string;
  teamStatus: string;
  teamCreatedAt: number;
  latestSeq: number;
  boardEpoch: number;
  messages: OrcaTeamMessageRecord[];
  bodyTruncatedById: Record<string, boolean>;
  links: OrcaTeamLinkRecord[];
  nextBeforeCursor: OrcaBoardPageCursor | null;
  hasMore: boolean;
  totalAuthorizedCount: number;
  disconnectPreviewByPair?: Record<string, OrcaPairDisconnectPreview>;
}

export interface OrcaBoardDeltaTxData {
  resetRequired: boolean;
  resetReason?: OrcaBoardResetReason;
  dbInstanceId: string;
  teamId: string;
  teamStatus: string;
  teamCreatedAt: number;
  latestSeq: number;
  boardEpoch: number;
  changes: OrcaTeamMessageRecord[];
  bodyTruncatedById: Record<string, boolean>;
  links: OrcaTeamLinkRecord[];
  nextAfterSeq: number;
  hasMore: boolean;
  totalAuthorizedCount: number;
}

export type OrcaTeamLinkStatus = 'active' | 'disconnected';
export type OrcaTeamLinkDecisionSource = 'user' | 'lead';
export type OrcaTeamMessageChannelKind = 'peer' | 'lead_report';
export type OrcaTeamMessageKind = 'request' | 'notice' | 'reply' | 'correction' | 'report';
export type OrcaTeamMessageDeliveryMode = 'queue' | 'steer';
export type OrcaTeamMessageDeliveryStatus =
  | 'pending'
  | 'queued'
  | 'accepted'
  | 'delivered'
  | 'uncertain'
  | 'rejected'
  | 'cancelled'
  | 'voided_disconnected'
  | 'merged'
  | 'recorded';

export interface OrcaTeamLinkRecord {
  id: string;
  teamId: string;
  memberASessionId: string;
  memberBSessionId: string;
  status: OrcaTeamLinkStatus;
  decisionSource: OrcaTeamLinkDecisionSource;
  linkEpoch: number;
  createdAt: number;
  updatedAt: number;
}

export type OrcaReviewNoticeRecipientRole = 'lead' | 'reporter';
export type OrcaReviewNoticeDeliveryState =
  | 'not_sent'
  | 'queued'
  | 'active'
  | 'accepted'
  | 'skipped_inactive'
  | 'rejected'
  | 'unknown';

export interface OrcaReviewNoticeStoredReceipt {
  clientId: string;
  targetSessionId: string;
  state: Exclude<OrcaReviewNoticeDeliveryState, 'not_sent'>;
  errorCode?: string;
  updatedAt: number;
}

export interface OrcaReviewNoticePairReceipts {
  lead?: OrcaReviewNoticeStoredReceipt;
  reporter?: OrcaReviewNoticeStoredReceipt;
}

export type OrcaLeadAssignmentSettlementState =
  | 'settled'
  | 'reminded'
  | 'delivery_unknown'
  | 'error_settled';

export interface OrcaLeadAssignmentReportCoverage {
  delivered?: boolean;
  queuedReportIds?: string[];
}

export interface OrcaTeamMessageReferences {
  replyToMessageIds?: string[];
  correctsMessageId?: string;
  adoptedMessageIds?: string[];
  reviewNotices?: Record<string, OrcaReviewNoticePairReceipts>;
  leadAssignmentSettlement?: OrcaLeadAssignmentSettlementState;
  leadAssignmentReportCoverage?: OrcaLeadAssignmentReportCoverage;
}

export interface OrcaTeamMessageRecord {
  id: string;
  teamId: string;
  senderSessionId: string;
  recipientSessionId: string;
  requestId: string;
  channelKind: OrcaTeamMessageChannelKind;
  linkEpoch: number | null;
  messageKind: OrcaTeamMessageKind;
  expectsReply: boolean;
  references: OrcaTeamMessageReferences | null;
  replyToMessageIds: string[];
  replyToMessageId: string | null;
  correctsMessageId: string | null;
  adoptedMessageIds: string[];
  assignmentId: string | null;
  body: string;
  deliveryMode: OrcaTeamMessageDeliveryMode;
  deliveryStatus: OrcaTeamMessageDeliveryStatus;
  mergedIntoMessageId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  voidNotifiedAt: number | null;
  revision: number;
  changeSeq: number;
  createdAt: number;
  updatedAt: number;
}

export interface OrcaTeamLinkBatchChange {
  id: string;
  memberASessionId: string;
  memberBSessionId: string;
  action: 'connect' | 'disconnect';
  expectedLink?: OrcaLinkExpectedState;
  expectedVoidableMessageIds?: string[];
  expectedUncertainMessageIds?: string[];
}

export type OrcaPeerCollabTxArgs =
  | {
      action: 'setLinksBatch';
      teamId: string;
      actor: OrcaTeamLinkDecisionSource;
      now: number;
      changes: OrcaTeamLinkBatchChange[];
      excludeMessageIds?: string[];
      confirmedQueuedMessageIds?: string[];
      restoredQueueSessionIds?: string[];
    }
  | {
      action: 'listLinks';
      teamId: string;
      memberSessionId?: string;
      activeOnly?: boolean;
    }
  | {
      action: 'getLink';
      teamId: string;
      memberASessionId: string;
      memberBSessionId: string;
    }
  | {
      action: 'reservePeerMessage';
      id: string;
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
      now: number;
    }
  | {
      action: 'recordLeadReportAdoption';
      id: string;
      teamId: string;
      reporterSessionId: string;
      leadSessionId: string;
      reportId: string;
      adoptedMessageIds: string[];
      correctsMessageId?: string;
      summary?: string;
      now: number;
    }
  | {
      action: 'finalizeDelivery';
      id: string;
      nextStatus: 'queued' | 'accepted' | 'delivered' | 'uncertain' | 'rejected';
      allowFromVoidedOrUncertain?: boolean;
      mergedMessageIds?: string[];
      errorCode?: string | null;
      errorMessage?: string | null;
      now: number;
    }
  | {
      action: 'claimForDequeue';
      teamId?: string;
      messageId: string;
      mergedMessageIds?: string[];
      mergedBody?: string;
      expectedLinkEpoch?: number;
      markAccepted?: boolean;
      allowReclaimedSteer?: boolean;
      now: number;
    }
  | {
      action: 'reclaimUnconsumedSteer';
      messageId: string;
      now: number;
    }
  | {
      action: 'inspectPeerQueueItems';
      messageIds: string[];
      voidStale?: boolean;
      now: number;
    }
  | {
      action: 'editMessage';
      teamId: string;
      messageId: string;
      callerSessionId: string;
      body: string;
      expectedRevision?: number;
      now: number;
    }
  | {
      action: 'cancelMessage';
      teamId: string;
      messageId: string;
      callerSessionId: string;
      now: number;
    }
  | {
      action: 'mergeMessages';
      teamId: string;
      survivorMessageId: string;
      absorbedMessageIds: string[];
      callerSessionId: string;
      mergedBody: string;
      allowAlreadyMerged?: boolean;
      now: number;
    }
  | {
      action: 'markVoidNotified';
      messageIds: string[];
      now: number;
    }
  | {
      action: 'listPendingVoidNotices';
      teamId?: string;
      limit?: number;
      afterCursor?: { createdAt: number; id: string };
    }
  | {
      action: 'markRemovedNotified';
      messageIds: string[];
      now: number;
    }
  | {
      action: 'listPendingRemovedNotices';
      teamId?: string;
      limit?: number;
      afterCursor?: { createdAt: number; id: string };
    }
  | {
      action: 'voidPendingForMember';
      teamId: string;
      memberSessionId: string;
      reasonCode: string;
      reasonMessage: string;
      excludeMessageIds?: string[];
      confirmedQueuedMessageIds?: string[];
      now: number;
    }
  | {
      action: 'voidIfLinkStale';
      messageId: string;
      now: number;
    }
  | {
      action: 'listMessages';
      teamId: string;
      callerSessionId: string;
      callerRole: 'lead' | 'worker';
      channelKind?: OrcaTeamMessageChannelKind;
      limit?: number;
      summaryMaxChars?: number;
    }
  | {
      action: 'recordReviewNoticeReceipt';
      teamId: string;
      reportMessageId: string;
      correctionId: string;
      recipient: OrcaReviewNoticeRecipientRole;
      clientId: string;
      targetSessionId: string;
      state: Exclude<OrcaReviewNoticeDeliveryState, 'not_sent'>;
      errorCode?: string | null;
      allowResolveInFlight?: boolean;
      now: number;
    }
  | {
      action: 'markPeerUserMessageConfirmed';
      sessionId: string;
      clientId: string;
      actualClientId?: string;
    }
  | {
      action: 'hasConfirmedUserHandoff';
      sessionId: string;
      clientId: string;
    }
  | {
      action: 'reconcileConfirmedPendingPeerMessages';
      teamId: string;
      excludeClientIds?: string[];
      now: number;
    }
  | {
      action: 'reconcileTombstonedPeerMessages';
      teamId: string;
      messageIds?: string[];
      excludeClientIds?: string[];
      confirmedQueuedMessageIds?: string[];
      restoredQueueSessionIds?: string[];
      excludeRecipientSessionIds?: string[];
      now: number;
    }
  | {
      action: 'reconcilePendingPeerMessage';
      messageId: string;
      coordinatorChecked?: boolean;
      coordinatorInQueue?: boolean;
      coordinatorRetryable?: boolean;
      coordinatorMergedIntoId?: string;
      coordinatorUncertain?: boolean;
      coordinatorRemoved?: boolean;
      now: number;
    }
  | {
      action: 'getMessageById';
      teamId: string;
      messageId: string;
      callerSessionId: string;
      callerRole: 'lead' | 'worker';
    }
  | {
      action: 'getLeadReportByReportId';
      teamId: string;
      reportId: string;
      reporterSessionId?: string;
    }
  | {
      action: 'listTeamPeerGraph';
      teamId: string;
      mode?: 'full' | 'wait' | 'review';
      includeMessageIds?: string[];
      excludeNoticeClientIds?: string[];
    }
  | {
      action: 'getMessagesByIds';
      teamId: string;
      messageIds: string[];
      includeBody?: boolean;
    }
  | {
      action: 'listActivePeerCollabTeams';
    }
  | {
      action: 'listTeamsPendingDisableEpoch';
      deviceDisableEpoch: number;
      includeAllActive?: boolean;
      teamId?: string;
    }
  | {
      action: 'advanceTeamDisableEpoch';
      teamId: string;
      disableEpoch: number;
    }
  | {
      action: 'voidPendingForTeam';
      teamId: string;
      reasonCode: string;
      reasonMessage: string;
      excludeMessageIds?: string[];
      confirmedQueuedMessageIds?: string[];
      advanceDisableEpoch?: number;
      now: number;
    }
  | {
      action: 'recordLeadAssignmentSettlement';
      teamId: string;
      senderSessionId: string;
      assignmentId: string;
      settlement?: OrcaLeadAssignmentSettlementState | null;
      onlyIfCurrent?: OrcaLeadAssignmentSettlementState;
      reportCoverage?: OrcaLeadAssignmentReportCoverage;
      removeQueuedReportIds?: string[];
    }
  | {
      action: 'getLeadAssignmentSettlements';
      teamId: string;
      senderSessionId: string;
      assignmentIds: string[];
    }
  | {
      action: 'getLeadAssignmentReportCoverage';
      teamId: string;
      senderSessionId: string;
      assignmentIds?: string[];
    }
  | {
      action: 'getBoardSnapshotPage';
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
    }
  | {
      action: 'listBoardDelta';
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
    }
  | {
      action: 'listDirectPeerCorrections';
      teamId: string;
      targetMessageId: string;
      callerSessionId: string;
      callerRole: 'lead' | 'worker';
      summaryMaxChars?: number;
    };

export type OrcaPeerCollabTxResult =
  | {
      ok: true;
      links?: OrcaTeamLinkRecord[];
      link?: OrcaTeamLinkRecord | null;
      voidedMessages?: OrcaTeamMessageRecord[];
      reconciledRemovedMessages?: OrcaTeamMessageRecord[];
      deduplicated?: boolean;
      message?: OrcaTeamMessageRecord | null;
      effectiveMessage?: OrcaTeamMessageRecord | null;
      updated?: boolean;
      action?: 'allow';
      pendingResolution?: 'already_settled' | 'accepted' | 'queued' | 'uncertain' | 'removed' | 'voided' | 'resume_dispatch';
      items?: Array<{
        id: string;
        state: 'actionable' | 'voided' | 'settled' | 'uncertain' | 'missing';
        message: OrcaTeamMessageRecord | null;
        activeLinkEpoch: number | null;
      }>;
      survivor?: OrcaTeamMessageRecord;
      absorbed?: OrcaTeamMessageRecord[];
      claimedIds?: string[];
      claimedMessages?: OrcaTeamMessageRecord[];
      messages?: OrcaTeamMessageRecord[];
      bodyTruncatedById?: Record<string, boolean>;
      adoptedMessages?: OrcaTeamMessageRecord[];
      correctionsByAdoptedId?: Record<string, OrcaTeamMessageRecord[]>;
      closedByNoticeQuestionIds?: string[];
      uncertainByNoticeQuestionIds?: string[];
      teamIds?: string[];
      leadAssignmentSettlement?: OrcaLeadAssignmentSettlementState | null;
      leadAssignmentSettlements?: Record<string, OrcaLeadAssignmentSettlementState>;
      leadAssignmentReportCoverage?: OrcaLeadAssignmentReportCoverage | null;
      leadAssignmentReportCoverages?: Record<string, OrcaLeadAssignmentReportCoverage>;
      boardSnapshot?: OrcaBoardSnapshotPageTxData;
      boardDelta?: OrcaBoardDeltaTxData;
      preconditionsEnforced?: boolean;
      hasMessageChanges?: boolean;
      txMaxChangeSeqByTeam?: Record<string, number>;
    }
  | {
      ok: false;
      errorCode: string;
      message: string;
      action?: 'discard';
      lockedPair?: [string, string];
      conflicts?: OrcaLinkPreconditionConflict[];
      existingMessage?: OrcaTeamMessageRecord;
      record?: OrcaTeamMessageRecord;
      txMaxChangeSeqByTeam?: Record<string, number>;
    };

export function runOrcaPeerCollabTransaction(
  db: Database.Database,
  raw: unknown,
): OrcaPeerCollabTxResult {
  const args = raw as OrcaPeerCollabTxArgs;
  if (!args || typeof args !== 'object' || typeof args.action !== 'string') {
    throw new Error('Invalid orcaPeerCollab transaction payload');
  }

  class RollbackResultError extends Error {
    readonly payload: OrcaPeerCollabTxResult;
    constructor(payload: OrcaPeerCollabTxResult) {
      super(payload.ok ? 'rollback' : payload.errorCode);
      this.payload = payload;
    }
  }

  function orderPair(a: string, b: string): [string, string] | null {
    const left = typeof a === 'string' ? a.trim() : '';
    const right = typeof b === 'string' ? b.trim() : '';
    if (!left || !right || left === right) return null;
    return left < right ? [left, right] : [right, left];
  }

  function normalizeIdList(rawIds: unknown): string[] {
    if (!Array.isArray(rawIds)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const entry of rawIds) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      result.push(trimmed);
    }
    return result;
  }

  const VALID_REVIEW_RECEIPT_STATES = new Set<Exclude<OrcaReviewNoticeDeliveryState, 'not_sent'>>([
    'queued',
    'active',
    'accepted',
    'skipped_inactive',
    'rejected',
    'unknown',
  ]);

  function isInvalidatedDeliveryStatus(status: unknown): boolean {
    return status === 'cancelled' || status === 'merged' || status === 'voided_disconnected';
  }

  function parseStoredReviewReceipt(rawEntry: unknown): OrcaReviewNoticeStoredReceipt | undefined {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return undefined;
    const obj = rawEntry as Record<string, unknown>;
    const clientId = typeof obj.clientId === 'string' ? obj.clientId.trim() : '';
    const targetSessionId = typeof obj.targetSessionId === 'string' ? obj.targetSessionId.trim() : '';
    const state = typeof obj.state === 'string'
      ? (obj.state as Exclude<OrcaReviewNoticeDeliveryState, 'not_sent'>)
      : undefined;
    const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
      ? obj.updatedAt
      : 0;
    if (!clientId || !targetSessionId || !state || !VALID_REVIEW_RECEIPT_STATES.has(state)) {
      return undefined;
    }
    const errorCode = typeof obj.errorCode === 'string' && obj.errorCode.trim().length > 0
      ? obj.errorCode.trim()
      : undefined;
    return {
      clientId,
      targetSessionId,
      state,
      ...(errorCode ? { errorCode } : {}),
      updatedAt,
    };
  }

  function parseReviewNotices(rawMap: unknown): Record<string, OrcaReviewNoticePairReceipts> | undefined {
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return undefined;
    const out: Record<string, OrcaReviewNoticePairReceipts> = {};
    for (const [corrId, rawPair] of Object.entries(rawMap as Record<string, unknown>)) {
      const trimmedCorrId = corrId.trim();
      if (!trimmedCorrId || !rawPair || typeof rawPair !== 'object' || Array.isArray(rawPair)) continue;
      const pairObj = rawPair as Record<string, unknown>;
      const lead = parseStoredReviewReceipt(pairObj.lead);
      const reporter = parseStoredReviewReceipt(pairObj.reporter);
      if (!lead && !reporter) continue;
      out[trimmedCorrId] = {
        ...(lead ? { lead } : {}),
        ...(reporter ? { reporter } : {}),
      };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  const LEAD_ASSIGNMENT_SETTLEMENT_RANK: Record<OrcaLeadAssignmentSettlementState, number> = {
    error_settled: 1,
    reminded: 2,
    delivery_unknown: 3,
    settled: 4,
  };

  function parseLeadAssignmentSettlement(raw: unknown): OrcaLeadAssignmentSettlementState | undefined {
    if (
      raw === 'settled'
      || raw === 'reminded'
      || raw === 'delivery_unknown'
      || raw === 'error_settled'
    ) {
      return raw;
    }
    return undefined;
  }

  function mergeLeadAssignmentSettlement(
    a: OrcaLeadAssignmentSettlementState | undefined,
    b: OrcaLeadAssignmentSettlementState | undefined,
  ): OrcaLeadAssignmentSettlementState | undefined {
    if (!a) return b;
    if (!b) return a;
    return LEAD_ASSIGNMENT_SETTLEMENT_RANK[b] >= LEAD_ASSIGNMENT_SETTLEMENT_RANK[a] ? b : a;
  }

  function resolveNextLeadAssignmentSettlement(
    prev: OrcaLeadAssignmentSettlementState | undefined,
    next: OrcaLeadAssignmentSettlementState | null,
    onlyIfCurrent?: OrcaLeadAssignmentSettlementState,
  ): OrcaLeadAssignmentSettlementState | undefined {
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
  }

  function parseLeadAssignmentReportCoverage(raw: unknown): OrcaLeadAssignmentReportCoverage | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const delivered = obj.delivered === true;
    const queuedReportIds = normalizeIdList(obj.queuedReportIds);
    if (!delivered && queuedReportIds.length === 0) return undefined;
    return {
      ...(delivered ? { delivered: true } : {}),
      ...(queuedReportIds.length > 0 ? { queuedReportIds } : {}),
    };
  }

  function mergeLeadAssignmentReportCoverage(
    a: OrcaLeadAssignmentReportCoverage | undefined,
    b: OrcaLeadAssignmentReportCoverage | undefined,
  ): OrcaLeadAssignmentReportCoverage | undefined {
    const left = parseLeadAssignmentReportCoverage(a);
    const right = parseLeadAssignmentReportCoverage(b);
    if (!left) return right;
    if (!right) return left;
    const delivered = left.delivered === true || right.delivered === true;
    const queuedReportIds = normalizeIdList([
      ...(left.queuedReportIds ?? []),
      ...(right.queuedReportIds ?? []),
    ]);
    if (!delivered && queuedReportIds.length === 0) return undefined;
    return {
      ...(delivered ? { delivered: true } : {}),
      ...(queuedReportIds.length > 0 ? { queuedReportIds } : {}),
    };
  }

  function parseReferences(rawJson: unknown): OrcaTeamMessageReferences | null {
    if (typeof rawJson !== 'string' || !rawJson.trim()) return null;
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const replyToMessageIds = normalizeIdList(parsed.replyToMessageIds);
      const adoptedMessageIds = normalizeIdList(parsed.adoptedMessageIds);
      const correctsMessageId =
        typeof parsed.correctsMessageId === 'string' && parsed.correctsMessageId.trim().length > 0
          ? parsed.correctsMessageId.trim()
          : undefined;
      const reviewNotices = parseReviewNotices(parsed.reviewNotices);
      const leadAssignmentSettlement = parseLeadAssignmentSettlement(parsed.leadAssignmentSettlement);
      const leadAssignmentReportCoverage = parseLeadAssignmentReportCoverage(parsed.leadAssignmentReportCoverage);
      if (
        !replyToMessageIds.length
        && !adoptedMessageIds.length
        && !correctsMessageId
        && !reviewNotices
        && !leadAssignmentSettlement
        && !leadAssignmentReportCoverage
      ) {
        return null;
      }
      return {
        ...(replyToMessageIds.length ? { replyToMessageIds } : {}),
        ...(correctsMessageId ? { correctsMessageId } : {}),
        ...(adoptedMessageIds.length ? { adoptedMessageIds } : {}),
        ...(reviewNotices ? { reviewNotices } : {}),
        ...(leadAssignmentSettlement ? { leadAssignmentSettlement } : {}),
        ...(leadAssignmentReportCoverage ? { leadAssignmentReportCoverage } : {}),
      };
    } catch {
      return null;
    }
  }

  function encodeReferences(refs: OrcaTeamMessageReferences): string | null {
    const replyToMessageIds = normalizeIdList(refs.replyToMessageIds);
    const adoptedMessageIds = normalizeIdList(refs.adoptedMessageIds);
    const correctsMessageId =
      typeof refs.correctsMessageId === 'string' && refs.correctsMessageId.trim().length > 0
        ? refs.correctsMessageId.trim()
        : undefined;
    const reviewNotices = parseReviewNotices(refs.reviewNotices);
    const leadAssignmentSettlement = parseLeadAssignmentSettlement(refs.leadAssignmentSettlement);
    const leadAssignmentReportCoverage = parseLeadAssignmentReportCoverage(refs.leadAssignmentReportCoverage);
    if (
      !replyToMessageIds.length
      && !adoptedMessageIds.length
      && !correctsMessageId
      && !reviewNotices
      && !leadAssignmentSettlement
      && !leadAssignmentReportCoverage
    ) {
      return null;
    }
    return JSON.stringify({
      ...(replyToMessageIds.length ? { replyToMessageIds } : {}),
      ...(correctsMessageId ? { correctsMessageId } : {}),
      ...(adoptedMessageIds.length ? { adoptedMessageIds } : {}),
      ...(reviewNotices ? { reviewNotices } : {}),
      ...(leadAssignmentSettlement ? { leadAssignmentSettlement } : {}),
      ...(leadAssignmentReportCoverage ? { leadAssignmentReportCoverage } : {}),
    });
  }

  function formatBoundedSummaryText(raw: string, maxChars: number): string {
    const collapsed = raw.replace(/\s+/g, ' ').trim();
    if (!collapsed) return '';
    const chars = Array.from(collapsed);
    if (chars.length <= maxChars) return collapsed;
    return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`;
  }

  function formatBoundedSummaryWithTruncation(
    raw: string,
    maxChars: number,
    originalBodyLength: number,
    sqlSliceLimit: number,
  ): { summary: string; truncated: boolean } {
    const collapsed = raw.replace(/\s+/g, ' ').trim();
    if (!collapsed) return { summary: '', truncated: false };
    const chars = Array.from(collapsed);
    const wasSqlClipped = originalBodyLength > sqlSliceLimit;
    if (chars.length <= maxChars && !wasSqlClipped) {
      return { summary: collapsed, truncated: false };
    }
    const clipped = chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd();
    return { summary: `${clipped}…`, truncated: true };
  }

  function toLinkRecord(row: Record<string, unknown>): OrcaTeamLinkRecord {
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      memberASessionId: String(row.member_a_session_id),
      memberBSessionId: String(row.member_b_session_id),
      status: row.status === 'disconnected' ? 'disconnected' : 'active',
      decisionSource: row.decision_source === 'user' ? 'user' : 'lead',
      linkEpoch: Number(row.link_epoch),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  function toMessageRecord(row: Record<string, unknown>): OrcaTeamMessageRecord {
    const refs = parseReferences(row.references_json);
    const replyToMessageIds = refs?.replyToMessageIds ?? [];
    const adoptedMessageIds = refs?.adoptedMessageIds ?? [];
    const correctsMessageId = refs?.correctsMessageId ?? null;
    const deliveryStatus = row.delivery_status as OrcaTeamMessageDeliveryStatus;
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      senderSessionId: String(row.sender_session_id),
      recipientSessionId: String(row.recipient_session_id),
      requestId: String(row.request_id),
      channelKind: row.channel_kind === 'lead_report' ? 'lead_report' : 'peer',
      linkEpoch: row.link_epoch === null || row.link_epoch === undefined ? null : Number(row.link_epoch),
      messageKind: row.message_kind as OrcaTeamMessageKind,
      expectsReply: Number(row.expects_reply) === 1,
      references: refs,
      replyToMessageIds,
      replyToMessageId: replyToMessageIds[0] ?? null,
      correctsMessageId,
      adoptedMessageIds,
      assignmentId: row.assignment_id === null || row.assignment_id === undefined ? null : String(row.assignment_id),
      body: isInvalidatedDeliveryStatus(deliveryStatus) ? '' : String(row.body),
      deliveryMode: row.delivery_mode === 'steer' ? 'steer' : 'queue',
      deliveryStatus,
      mergedIntoMessageId:
        row.merged_into_message_id === null || row.merged_into_message_id === undefined
          ? null
          : String(row.merged_into_message_id),
      errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
      errorMessage: row.error_message === null || row.error_message === undefined ? null : String(row.error_message),
      voidNotifiedAt:
        row.void_notified_at === null || row.void_notified_at === undefined ? null : Number(row.void_notified_at),
      revision: Number(row.revision),
      changeSeq: Number(row.change_seq ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  const selectLinkByPair = db.prepare(
    `SELECT * FROM orca_team_links WHERE team_id = ? AND member_a_session_id = ? AND member_b_session_id = ?`,
  );
  const selectMessageById = db.prepare(`SELECT * FROM orca_team_messages WHERE id = ?`);
  const selectMessageBySenderReq = db.prepare(
    `SELECT * FROM orca_team_messages WHERE team_id = ? AND sender_session_id = ? AND request_id = ?`,
  );
  const allocateTeamChangeSeqStmt = db.prepare(
    `UPDATE orca_teams
     SET board_change_seq = MAX(
       board_change_seq,
       COALESCE((SELECT MAX(change_seq) FROM orca_team_messages WHERE team_id = ?), 0)
     ) + 1
     WHERE id = ?
     RETURNING board_change_seq`,
  );
  const selectFallbackMaxChangeSeqStmt = db.prepare(
    `SELECT COALESCE(MAX(change_seq), 0) AS max_seq FROM orca_team_messages WHERE team_id = ?`,
  );

  const txMaxChangeSeqByTeam = new Map<string, number>();

  function allocateTeamChangeSeq(teamId: string): number {
    const row = allocateTeamChangeSeqStmt.get(teamId, teamId) as { board_change_seq?: unknown } | undefined;
    let allocated: number;
    if (row && typeof row.board_change_seq === 'number' && Number.isFinite(row.board_change_seq)) {
      allocated = row.board_change_seq;
    } else {
      const fallback = selectFallbackMaxChangeSeqStmt.get(teamId) as { max_seq?: unknown } | undefined;
      allocated = Number(fallback?.max_seq ?? 0) + 1;
    }
    const prev = txMaxChangeSeqByTeam.get(teamId) ?? 0;
    if (allocated > prev) {
      txMaxChangeSeqByTeam.set(teamId, allocated);
    }
    return allocated;
  }

  function resolveMergedTarget(row: Record<string, unknown>): Record<string, unknown> {
    let current = row;
    const seen = new Set<string>([String(current.id)]);
    for (let hop = 0; hop < 16; hop += 1) {
      if (current.delivery_status !== 'merged' || typeof current.merged_into_message_id !== 'string') break;
      const nextId = current.merged_into_message_id;
      if (seen.has(nextId)) break;
      seen.add(nextId);
      const next = selectMessageById.get(nextId) as Record<string, unknown> | undefined;
      if (!next) break;
      current = next;
    }
    return current;
  }

  function hasConfirmedPeerHandoffReceipt(
    recipientSessionId: string,
    clientId: string,
    strictEvidence = false,
  ): boolean {
    try {
      const found = db
        .prepare(
          `SELECT 1 FROM messages
           WHERE session_id = ? AND role = 'user'
             AND json_valid(agent_meta)
             AND (
               (
                 client_id = ?
                 AND (
                   json_extract(agent_meta, '$.peerHandoffConfirmed') = 1
                   OR (json_extract(agent_meta, '$.delivery') = 'steer' AND rewind_at IS NULL)
                 )
               )
               OR (
                 json_extract(agent_meta, '$.peerCanonicalClientId') = ?
                 AND json_extract(agent_meta, '$.peerHandoffConfirmed') = 1
               )
             )
           LIMIT 1`,
        )
        .get(recipientSessionId, clientId, clientId);
      return Boolean(found);
    } catch (error) {
      if (strictEvidence) {
        throw new RollbackResultError({
          ok: false,
          errorCode: 'QUEUE_EVIDENCE_UNAVAILABLE',
          message: 'Peer handoff receipt evidence could not be read reliably',
        });
      }
      throw error;
    }
  }

  function promoteConfirmedHandoffRow(row: Record<string, unknown>, now: number): Record<string, unknown> {
    const changeSeq = allocateTeamChangeSeq(String(row.team_id));
    db.prepare(
      `UPDATE orca_team_messages
       SET delivery_status = 'accepted', error_code = NULL, error_message = NULL, change_seq = ?, updated_at = ?
       WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
    ).run(changeSeq, now, String(row.id));
    return (selectMessageById.get(String(row.id)) as Record<string, unknown> | undefined) ?? row;
  }

  function hasActiveUserMessageRow(
    recipientSessionId: string,
    messageId: string,
    strictEvidence = false,
  ): boolean {
    try {
      const found = db
        .prepare(
          `SELECT 1 FROM messages
           WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL
           LIMIT 1`,
        )
        .get(recipientSessionId, messageId);
      return Boolean(found);
    } catch {
      if (strictEvidence) {
        throw new RollbackResultError({
          ok: false,
          errorCode: 'QUEUE_EVIDENCE_UNAVAILABLE',
          message: 'Active message delivery evidence could not be read reliably',
        });
      }
      return false;
    }
  }

  function readPlainQueuedClientIdsFromSnapshot(
    recipientSessionId: string,
    cache: Map<string, Set<string>>,
    strictEvidence = false,
  ): Set<string> {
    const existing = cache.get(recipientSessionId);
    if (existing) return existing;
    const ids = new Set<string>();
    try {
      const snap = db
        .prepare(`SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?`)
        .get(recipientSessionId) as { payload?: unknown } | undefined;
      if (snap && typeof snap.payload === 'string') {
        const parsed = JSON.parse(snap.payload);
        if (!Array.isArray(parsed)) {
          if (strictEvidence) {
            throw new RollbackResultError({
              ok: false,
              errorCode: 'QUEUE_EVIDENCE_UNAVAILABLE',
              message: 'Queue snapshot payload is not an array',
            });
          }
        } else {
          const acceptedReplayIds = new Set<string>();
          for (const entry of parsed) {
            if (
              entry
              && typeof entry === 'object'
              && (entry as Record<string, unknown>).type === 'accepted-history-replay'
              && typeof (entry as Record<string, unknown>).clientId === 'string'
            ) {
              acceptedReplayIds.add(String((entry as Record<string, unknown>).clientId));
            }
          }
          for (const rawEntry of parsed) {
            if (!rawEntry || typeof rawEntry !== 'object') continue;
            const rec = rawEntry as Record<string, unknown>;
            const item =
              rec.type === 'unsent-input' && rec.item && typeof rec.item === 'object'
                ? (rec.item as Record<string, unknown>)
                : rec;
            if (typeof item.clientId !== 'string' || !item.clientId) continue;
            if (acceptedReplayIds.has(item.clientId) || item.acceptedReplay === true) continue;
            const batchDispatch = item.orcaBatchDispatch;
            if (batchDispatch === 'preparing' || batchDispatch === 'unconfirmed') continue;
            const peerMeta =
              item.orcaPeerDelivery && typeof item.orcaPeerDelivery === 'object'
                ? (item.orcaPeerDelivery as Record<string, unknown>)
                : null;
            if (peerMeta?.steerState === 'uncertain' || peerMeta?.deliveryState === 'uncertain') continue;
            ids.add(item.clientId);
            if (typeof peerMeta?.teamMessageId === 'string' && peerMeta.teamMessageId) {
              ids.add(peerMeta.teamMessageId);
            }
            if (Array.isArray(item.mergedDeliveryClientIds)) {
              for (const mid of item.mergedDeliveryClientIds) {
                if (typeof mid === 'string' && mid) ids.add(mid);
              }
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof RollbackResultError) throw error;
      if (strictEvidence) {
        throw new RollbackResultError({
          ok: false,
          errorCode: 'QUEUE_EVIDENCE_UNAVAILABLE',
          message: 'Queue snapshot evidence could not be read reliably',
        });
      }
    }
    cache.set(recipientSessionId, ids);
    return ids;
  }

  function checkActiveTeamAndMembers(
    teamId: string,
    senderSessionId: string,
    recipientSessionId: string,
  ): { ok: true } | { ok: false; errorCode: 'TEAM_NOT_ACTIVE' | 'MEMBER_ARCHIVED'; message: string } {
    const teamRow = db
      .prepare(`SELECT status FROM orca_teams WHERE id = ?`)
      .get(teamId) as { status?: unknown } | undefined;
    if (!teamRow) return { ok: true };
    if (teamRow.status !== 'active') {
      return { ok: false, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
    }
    const sessionRows = db
      .prepare(`SELECT id, status FROM sessions WHERE id IN (?, ?)`)
      .all(senderSessionId, recipientSessionId) as Array<{ id?: unknown; status?: unknown }>;
    const statusById = new Map(sessionRows.map((r) => [String(r.id), String(r.status)]));
    if (statusById.get(senderSessionId) !== 'active' || statusById.get(recipientSessionId) !== 'active') {
      return { ok: false, errorCode: 'MEMBER_ARCHIVED', message: 'Peer worker was archived or removed' };
    }
    return { ok: true };
  }

  function hasRemovedReceiptRow(recipientSessionId: string, clientId: string): boolean {
    const rows = db
      .prepare(
        `SELECT role, rewind_at,
            coalesce(created_at <= (SELECT cleared_at FROM sessions WHERE id = ?), 0) AS cleared
          FROM messages
          WHERE session_id = ? AND client_id = ?`,
      )
      .all(recipientSessionId, recipientSessionId, clientId) as Array<{
      role?: unknown;
      rewind_at?: unknown;
      cleared?: unknown;
    }>;
    return rows.some(
      (msgRow) => msgRow.role !== 'user' || msgRow.rewind_at !== null || Number(msgRow.cleared) === 1,
    );
  }

  function inspectSnapshotPendingEntryState(
    recipientSessionId: string,
    messageId: string,
  ): { state: 'plain_queued' | 'uncertain' | 'absent'; mergedIntoMessageId?: string } {
    try {
      const snap = db
        .prepare(`SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?`)
        .get(recipientSessionId) as { payload?: unknown } | undefined;
      if (!snap || typeof snap.payload !== 'string') return { state: 'absent' };
      const parsed = JSON.parse(snap.payload);
      if (!Array.isArray(parsed)) return { state: 'absent' };
      for (const entry of parsed) {
        if (
          entry
          && typeof entry === 'object'
          && (entry as Record<string, unknown>).type === 'accepted-history-replay'
          && (entry as Record<string, unknown>).clientId === messageId
        ) {
          return { state: 'uncertain' };
        }
      }
      for (const rawEntry of parsed) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const rec = rawEntry as Record<string, unknown>;
        const item =
          rec.type === 'unsent-input' && rec.item && typeof rec.item === 'object'
            ? (rec.item as Record<string, unknown>)
            : rec;
        const peerMeta =
          item.orcaPeerDelivery && typeof item.orcaPeerDelivery === 'object'
            ? (item.orcaPeerDelivery as Record<string, unknown>)
            : null;
        const mergedIds = Array.isArray(item.mergedDeliveryClientIds)
          ? item.mergedDeliveryClientIds.filter((id): id is string => typeof id === 'string')
          : [];
        const directMatch = item.clientId === messageId || peerMeta?.teamMessageId === messageId;
        const mergedMatch = !directMatch && mergedIds.includes(messageId);
        if (!directMatch && !mergedMatch) continue;
        if (
          item.acceptedReplay === true
          || item.orcaBatchDispatch === 'preparing'
          || item.orcaBatchDispatch === 'unconfirmed'
          || peerMeta?.steerState === 'uncertain'
          || peerMeta?.deliveryState === 'uncertain'
        ) {
          return { state: 'uncertain' };
        }
        const survivorId =
          typeof peerMeta?.teamMessageId === 'string' && peerMeta.teamMessageId
            ? peerMeta.teamMessageId
            : typeof item.clientId === 'string' && item.clientId
              ? item.clientId
              : undefined;
        return {
          state: 'plain_queued',
          ...(mergedMatch && survivorId && survivorId !== messageId ? { mergedIntoMessageId: survivorId } : {}),
        };
      }
      return { state: 'absent' };
    } catch {
      return { state: 'uncertain' };
    }
  }

  function hasConfirmedTombstoneReceipt(
    recipientSessionId: string,
    clientId: string,
    strictEvidence = false,
  ): boolean {
    try {
      const rows = db
        .prepare(
          `SELECT role FROM messages
           WHERE session_id = ? AND client_id = ?`,
        )
        .all(recipientSessionId, clientId) as Array<{ role?: unknown }>;
      let sawTombstone = false;
      for (const row of rows) {
        if (row.role === 'user') return false;
        if (row.role === 'message_tombstone') sawTombstone = true;
      }
      return sawTombstone;
    } catch (error) {
      if (strictEvidence) {
        throw new RollbackResultError({
          ok: false,
          errorCode: 'QUEUE_EVIDENCE_UNAVAILABLE',
          message: 'Peer cancellation receipt evidence could not be read reliably',
        });
      }
      return false;
    }
  }

  type DisconnectRowClassification =
    | 'excluded_in_flight'
    | 'confirmed_handoff'
    | 'voidable'
    | 'confirmed_removed'
    | 'uncertain';

  function sortUniqueIds(ids?: readonly string[]): string[] {
    return [...new Set(normalizeIdList(ids))].sort();
  }

  function sameSortedIds(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function classifyDisconnectRow(
    row: Record<string, unknown>,
    opts: {
      excluded: Set<string>;
      confirmedQueued: Set<string>;
      restoredQueueSessions?: Set<string>;
      plainQueuedCache: Map<string, Set<string>>;
      strictEvidence?: boolean;
    },
  ): DisconnectRowClassification {
    const rowId = String(row.id);
    if (opts.excluded.has(rowId)) return 'excluded_in_flight';
    const recipientSessionId = String(row.recipient_session_id);
    if (hasConfirmedPeerHandoffReceipt(recipientSessionId, rowId, opts.strictEvidence)) {
      return 'confirmed_handoff';
    }
    const inQueue = opts.restoredQueueSessions?.has(recipientSessionId)
      ? opts.confirmedQueued.has(rowId)
      : (
          opts.confirmedQueued.has(rowId)
          || readPlainQueuedClientIdsFromSnapshot(
            recipientSessionId,
            opts.plainQueuedCache,
            opts.strictEvidence,
          ).has(rowId)
        );
    const hasActiveUserRow = hasActiveUserMessageRow(
      recipientSessionId,
      rowId,
      opts.strictEvidence,
    );
    if (inQueue && !hasActiveUserRow) {
      return 'voidable';
    }
    if (!inQueue && !hasActiveUserRow && hasConfirmedTombstoneReceipt(recipientSessionId, rowId, opts.strictEvidence)) {
      const snapState = inspectSnapshotPendingEntryState(recipientSessionId, rowId);
      if (opts.restoredQueueSessions?.has(recipientSessionId)) {
        if (snapState.state !== 'uncertain') {
          return 'confirmed_removed';
        }
      } else if (snapState.state === 'absent') {
        return 'confirmed_removed';
      }
    }
    return 'uncertain';
  }

  function classifyPairDisconnectMessages(
    teamId: string,
    memberA: string,
    memberB: string,
    opts: {
      excluded: Set<string>;
      confirmedQueued: Set<string>;
      restoredQueueSessions?: Set<string>;
      plainQueuedCache: Map<string, Set<string>>;
      strictEvidence?: boolean;
    },
  ): {
    voidableMessageIds: string[];
    uncertainMessageIds: string[];
    inFlightMessageIds: string[];
  } {
    const rows = db
      .prepare(
        `SELECT id, team_id, sender_session_id, recipient_session_id, delivery_status
         FROM orca_team_messages
         WHERE team_id = ? AND channel_kind = 'peer'
           AND ((sender_session_id = ? AND recipient_session_id = ?) OR (sender_session_id = ? AND recipient_session_id = ?))
           AND delivery_status IN ('pending', 'queued')`,
      )
      .all(teamId, memberA, memberB, memberB, memberA) as Record<string, unknown>[];
    const voidable: string[] = [];
    const uncertain: string[] = [];
    const inFlight: string[] = [];
    for (const row of rows) {
      const rowId = String(row.id);
      const cls = classifyDisconnectRow(row, opts);
      if (cls === 'voidable') voidable.push(rowId);
      else if (cls === 'uncertain') uncertain.push(rowId);
      else if (cls === 'excluded_in_flight') inFlight.push(rowId);
    }
    voidable.sort();
    uncertain.sort();
    inFlight.sort();
    return {
      voidableMessageIds: voidable,
      uncertainMessageIds: uncertain,
      inFlightMessageIds: inFlight,
    };
  }

  function settleDisconnectOrArchiveRow(
    row: Record<string, unknown>,
    opts: {
      excluded: Set<string>;
      confirmedQueued: Set<string>;
      restoredQueueSessions?: Set<string>;
      plainQueuedCache: Map<string, Set<string>>;
      strictEvidence?: boolean;
      reasonCode: string;
      reasonMessage: string;
      bumpRevision: boolean;
      now: number;
      reconciledRemovedOut?: OrcaTeamMessageRecord[];
    },
  ): OrcaTeamMessageRecord | null {
    const rowId = String(row.id);
    const cls = classifyDisconnectRow(row, opts);
    if (cls === 'excluded_in_flight') return null;
    if (cls === 'confirmed_handoff') {
      promoteConfirmedHandoffRow(row, opts.now);
      return null;
    }
    if (cls === 'confirmed_removed') {
      const changeSeq = allocateTeamChangeSeq(String(row.team_id));
      const changed = db.prepare(
        `UPDATE orca_team_messages
         SET delivery_status = 'rejected', error_code = 'DELIVERY_REMOVED',
             error_message = 'Peer message was removed before delivery confirmation',
             change_seq = ?, updated_at = ?
         WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
      ).run(changeSeq, opts.now, rowId);
      if (changed.changes > 0 && opts.reconciledRemovedOut) {
        const updated = selectMessageById.get(rowId) as Record<string, unknown> | undefined;
        if (updated) opts.reconciledRemovedOut.push(toMessageRecord(updated));
      }
      return null;
    }
    if (cls === 'voidable') {
      const changeSeq = allocateTeamChangeSeq(String(row.team_id));
      db.prepare(
        opts.bumpRevision
          ? `UPDATE orca_team_messages
             SET delivery_status = 'voided_disconnected', error_code = ?, error_message = ?,
                 revision = revision + 1, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status IN ('pending', 'queued')`
          : `UPDATE orca_team_messages
             SET delivery_status = 'voided_disconnected', error_code = ?, error_message = ?, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
      ).run(opts.reasonCode, opts.reasonMessage, changeSeq, opts.now, rowId);
      const updatedRow = selectMessageById.get(rowId) as Record<string, unknown>;
      return toMessageRecord(updatedRow);
    }
    const changeSeq = allocateTeamChangeSeq(String(row.team_id));
    db.prepare(
      opts.bumpRevision
        ? `UPDATE orca_team_messages
           SET delivery_status = 'uncertain', error_code = 'DELIVERY_UNKNOWN',
               error_message = 'Peer message delivery outcome unconfirmed at disconnect',
               revision = revision + 1, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued')`
        : `UPDATE orca_team_messages
           SET delivery_status = 'uncertain', error_code = 'DELIVERY_UNKNOWN',
               error_message = 'Peer message delivery outcome unconfirmed at disconnect', change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
    ).run(changeSeq, opts.now, rowId);
    return null;
  }

  function runImmediate(fn: () => OrcaPeerCollabTxResult): OrcaPeerCollabTxResult {
    try {
      return db.transaction(() => {
        txMaxChangeSeqByTeam.clear();
        const res = fn();
        if (txMaxChangeSeqByTeam.size > 0) {
          return {
            ...res,
            txMaxChangeSeqByTeam: Object.fromEntries(txMaxChangeSeqByTeam),
          };
        }
        return res;
      }).immediate();
    } catch (error) {
      if (error instanceof RollbackResultError) return error.payload;
      throw error;
    }
  }

  if (args.action === 'listLinks') {
    const rows = args.memberSessionId
      ? (db
          .prepare(
            args.activeOnly
              ? `SELECT * FROM orca_team_links WHERE team_id = ? AND status = 'active' AND (member_a_session_id = ? OR member_b_session_id = ?) ORDER BY member_a_session_id, member_b_session_id`
              : `SELECT * FROM orca_team_links WHERE team_id = ? AND (member_a_session_id = ? OR member_b_session_id = ?) ORDER BY member_a_session_id, member_b_session_id`,
          )
          .all(args.teamId, args.memberSessionId, args.memberSessionId) as Record<string, unknown>[])
      : (db
          .prepare(
            args.activeOnly
              ? `SELECT * FROM orca_team_links WHERE team_id = ? AND status = 'active' ORDER BY member_a_session_id, member_b_session_id`
              : `SELECT * FROM orca_team_links WHERE team_id = ? ORDER BY member_a_session_id, member_b_session_id`,
          )
          .all(args.teamId) as Record<string, unknown>[]);
    return { ok: true, links: rows.map(toLinkRecord) };
  }

  if (args.action === 'getLink') {
    const pair = orderPair(args.memberASessionId, args.memberBSessionId);
    if (!pair) return { ok: true, link: null };
    const row = selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown> | undefined;
    return { ok: true, link: row ? toLinkRecord(row) : null };
  }

  if (args.action === 'setLinksBatch') {
    return runImmediate(() => {
      const normalizedChanges: Array<{
        change: OrcaTeamLinkBatchChange;
        pair: [string, string];
        pairKey: string;
      }> = [];
      const seenPairs = new Set<string>();
      let hasPreconditions = false;
      for (const change of args.changes) {
        const pair = orderPair(change.memberASessionId, change.memberBSessionId);
        if (!pair) {
          throw new RollbackResultError({
            ok: false,
            errorCode: 'INVALID_PAIR',
            message: 'Link endpoints must be two distinct session IDs',
          });
        }
        const pairKey = `${pair[0]}::${pair[1]}`;
        if (seenPairs.has(pairKey)) {
          throw new RollbackResultError({
            ok: false,
            errorCode: 'DUPLICATE_PAIR',
            message: 'Duplicate link pair in batch',
          });
        }
        seenPairs.add(pairKey);
        if (
          change.action === 'connect'
          && (change.expectedVoidableMessageIds !== undefined
            || change.expectedUncertainMessageIds !== undefined)
        ) {
          throw new RollbackResultError({
            ok: false,
            errorCode: 'INVALID_ARGS',
            message: 'Disconnect impact preconditions are only valid for disconnect actions',
          });
        }
        if (
          change.expectedLink !== undefined
          || change.expectedVoidableMessageIds !== undefined
          || change.expectedUncertainMessageIds !== undefined
        ) {
          hasPreconditions = true;
        }
        normalizedChanges.push({ change, pair, pairKey });
      }

      const excluded = new Set(normalizeIdList(args.excludeMessageIds));
      const confirmedQueued = new Set(normalizeIdList(args.confirmedQueuedMessageIds));
      const restoredQueueSessions =
        args.restoredQueueSessionIds !== undefined
          ? new Set(normalizeIdList(args.restoredQueueSessionIds))
          : undefined;
      const plainQueuedCache = new Map<string, Set<string>>();

      if (hasPreconditions) {
        const conflicts: OrcaLinkPreconditionConflict[] = [];
        for (const { change, pair, pairKey } of normalizedChanges) {
          const existing = selectLinkByPair.get(args.teamId, pair[0], pair[1]) as
            | Record<string, unknown>
            | undefined;
          const actualLink: OrcaLinkPreconditionConflict['actualLink'] = existing
            ? {
                status: existing.status === 'disconnected' ? 'disconnected' : 'active',
                linkEpoch: Number(existing.link_epoch),
                decisionSource: existing.decision_source === 'user' ? 'user' : 'lead',
              }
            : {
                status: 'none',
                linkEpoch: 0,
                decisionSource: null,
              };
          const linkMismatch =
            change.expectedLink !== undefined
            && (actualLink.status !== change.expectedLink.status
              || actualLink.linkEpoch !== change.expectedLink.linkEpoch
              || (change.expectedLink.decisionSource !== undefined
                && actualLink.decisionSource !== change.expectedLink.decisionSource));

          let actualVoidableMessageIds: string[] = [];
          let actualUncertainMessageIds: string[] = [];
          let actualInFlightMessageIds: string[] = [];
          let impactMismatch = false;
          const needsDisconnectImpact =
            change.action === 'disconnect'
            && (change.expectedVoidableMessageIds !== undefined
              || change.expectedUncertainMessageIds !== undefined
              || linkMismatch);
          if (needsDisconnectImpact && actualLink.status === 'active') {
            const impact = classifyPairDisconnectMessages(args.teamId, pair[0], pair[1], {
              excluded,
              confirmedQueued,
              restoredQueueSessions,
              plainQueuedCache,
              strictEvidence: true,
            });
            actualVoidableMessageIds = impact.voidableMessageIds;
            actualUncertainMessageIds = impact.uncertainMessageIds;
            actualInFlightMessageIds = impact.inFlightMessageIds;
          }
          if (change.action === 'disconnect') {
            if (
              change.expectedVoidableMessageIds !== undefined
              && !sameSortedIds(
                actualVoidableMessageIds,
                sortUniqueIds(change.expectedVoidableMessageIds),
              )
            ) {
              impactMismatch = true;
            }
            if (
              change.expectedUncertainMessageIds !== undefined
              && !sameSortedIds(
                actualUncertainMessageIds,
                sortUniqueIds(change.expectedUncertainMessageIds),
              )
            ) {
              impactMismatch = true;
            }
          }
          if (linkMismatch || impactMismatch) {
            conflicts.push({
              pairKey,
              memberASessionId: pair[0],
              memberBSessionId: pair[1],
              reason: linkMismatch ? 'link_changed' : 'disconnect_impact_changed',
              actualLink,
              actualVoidableMessageIds,
              actualUncertainMessageIds,
              actualInFlightMessageIds,
            });
          }
        }
        if (conflicts.length > 0) {
          throw new RollbackResultError({
            ok: false,
            errorCode: 'PRECONDITION_CONFLICT',
            message: 'Link state or disconnect impact changed since confirmation',
            conflicts,
          });
        }
      }

      const updatedLinks: OrcaTeamLinkRecord[] = [];
      const voidedMessages: OrcaTeamMessageRecord[] = [];
      const reconciledRemovedMessages: OrcaTeamMessageRecord[] = [];
      let linksMutated = false;
      for (const { change, pair } of normalizedChanges) {
        const existing = selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown> | undefined;
        const desiredStatus: OrcaTeamLinkStatus = change.action === 'connect' ? 'active' : 'disconnected';
        if (args.actor === 'lead' && existing && existing.decision_source === 'user') {
          if (existing.status !== desiredStatus) {
            throw new RollbackResultError({
              ok: false,
              errorCode: 'USER_DECISION_LOCKED',
              lockedPair: pair,
              message: 'User-configured link state cannot be overridden by Lead',
            });
          }
          updatedLinks.push(toLinkRecord(existing));
          continue;
        }

        if (!existing) {
          db.prepare(
            `INSERT INTO orca_team_links
              (id, team_id, member_a_session_id, member_b_session_id, status, decision_source, link_epoch, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          ).run(change.id, args.teamId, pair[0], pair[1], desiredStatus, args.actor, args.now, args.now);
          linksMutated = true;
          const inserted = selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown>;
          updatedLinks.push(toLinkRecord(inserted));
          continue;
        }

        const prevStatus = existing.status === 'disconnected' ? 'disconnected' : 'active';
        const nextDecisionSource: OrcaTeamLinkDecisionSource =
          args.actor === 'user' ? 'user' : (existing.decision_source === 'user' ? 'user' : 'lead');
        if (prevStatus === desiredStatus) {
          if (existing.decision_source !== nextDecisionSource) {
            db.prepare(
              `UPDATE orca_team_links SET decision_source = ?, updated_at = ? WHERE id = ?`,
            ).run(nextDecisionSource, args.now, String(existing.id));
            linksMutated = true;
          }
          const refreshed = selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown>;
          updatedLinks.push(toLinkRecord(refreshed));
          continue;
        }

        const nextEpoch = Number(existing.link_epoch) + 1;
        db.prepare(
          `UPDATE orca_team_links SET status = ?, decision_source = ?, link_epoch = ?, updated_at = ? WHERE id = ?`,
        ).run(desiredStatus, nextDecisionSource, nextEpoch, args.now, String(existing.id));
        linksMutated = true;
        const refreshed = selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown>;
        updatedLinks.push(toLinkRecord(refreshed));

        if (desiredStatus === 'disconnected') {
          const toVoid = db
            .prepare(
              `SELECT * FROM orca_team_messages
               WHERE team_id = ? AND channel_kind = 'peer'
                 AND ((sender_session_id = ? AND recipient_session_id = ?) OR (sender_session_id = ? AND recipient_session_id = ?))
                 AND delivery_status IN ('pending', 'queued')`,
            )
            .all(args.teamId, pair[0], pair[1], pair[1], pair[0]) as Record<string, unknown>[];
          for (const row of toVoid) {
            const voided = settleDisconnectOrArchiveRow(row, {
              excluded,
              confirmedQueued,
              restoredQueueSessions,
              plainQueuedCache,
              strictEvidence: hasPreconditions,
              reasonCode: 'LINK_DISCONNECTED',
              reasonMessage: 'Peer link was disconnected',
              bumpRevision: false,
              now: args.now,
              reconciledRemovedOut: reconciledRemovedMessages,
            });
            if (voided) voidedMessages.push(voided);
          }
        }
      }
      const hadMessageChanges = txMaxChangeSeqByTeam.has(args.teamId);
      if (linksMutated && !hadMessageChanges) {
        allocateTeamChangeSeq(args.teamId);
      }
      return {
        ok: true,
        links: updatedLinks,
        voidedMessages,
        ...(reconciledRemovedMessages.length > 0 ? { reconciledRemovedMessages } : {}),
        ...(hasPreconditions ? { preconditionsEnforced: true } : {}),
        ...(hadMessageChanges ? { hasMessageChanges: true } : {}),
      };
    });
  }

  if (args.action === 'reservePeerMessage') {
    return runImmediate(() => {
      const pair = orderPair(args.senderSessionId, args.recipientSessionId);
      if (!pair) {
        return { ok: false, errorCode: 'INVALID_PAIR', message: 'Sender and recipient must be distinct' };
      }
      const requestId = args.requestId.trim();
      if (!requestId) {
        return { ok: false, errorCode: 'INVALID_ARGS', message: 'requestId is required' };
      }
      const existing = selectMessageBySenderReq.get(args.teamId, args.senderSessionId, requestId) as
        | Record<string, unknown>
        | undefined;
      if (existing) {
        if (existing.channel_kind !== 'peer' || existing.recipient_session_id !== args.recipientSessionId) {
          return {
            ok: false,
            errorCode: 'REQUEST_ID_CONFLICT',
            existingMessage: toMessageRecord(existing),
            message: 'Request ID already used for a different recipient or channel',
          };
        }
        if (
          Number(existing.revision) === 1
          && existing.delivery_status !== 'merged'
          && String(existing.body) !== args.body
        ) {
          return {
            ok: false,
            errorCode: 'REQUEST_ID_CONFLICT',
            existingMessage: toMessageRecord(existing),
            message: 'Request ID already used with different content',
          };
        }
        const effective = resolveMergedTarget(existing);
        return {
          ok: true,
          deduplicated: true,
          message: toMessageRecord(existing),
          effectiveMessage: toMessageRecord(effective),
        };
      }

      const linkRow = selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown> | undefined;
      if (!linkRow || linkRow.status !== 'active') {
        return { ok: false, errorCode: 'LINK_NOT_ACTIVE', message: 'Active peer link is required' };
      }

      const replyToMessageIds = normalizeIdList(args.replyToMessageIds);
      for (const refId of replyToMessageIds) {
        const refRow = selectMessageById.get(refId) as Record<string, unknown> | undefined;
        if (
          !refRow
          || refRow.team_id !== args.teamId
          || refRow.channel_kind !== 'peer'
          || refRow.sender_session_id !== args.recipientSessionId
          || refRow.recipient_session_id !== args.senderSessionId
        ) {
          return {
            ok: false,
            errorCode: 'INVALID_REFERENCE',
            message: `Invalid reply reference ${refId}`,
          };
        }
      }

      const correctsMessageId =
        typeof args.correctsMessageId === 'string' && args.correctsMessageId.trim().length > 0
          ? args.correctsMessageId.trim()
          : undefined;
      if (correctsMessageId) {
        const refRow = selectMessageById.get(correctsMessageId) as Record<string, unknown> | undefined;
        if (
          !refRow
          || refRow.team_id !== args.teamId
          || refRow.channel_kind !== 'peer'
          || refRow.sender_session_id !== args.senderSessionId
          || refRow.recipient_session_id !== args.recipientSessionId
        ) {
          return {
            ok: false,
            errorCode: 'INVALID_REFERENCE',
            message: `Invalid correction reference ${correctsMessageId}`,
          };
        }
      }

      let inheritedSettlement = parseLeadAssignmentSettlement(args.initialAssignmentSettlement);
      let inheritedReportCoverage = parseLeadAssignmentReportCoverage(args.initialAssignmentReportCoverage);
      const normalizedAssignmentId =
        typeof args.assignmentId === 'string' && args.assignmentId.trim().length > 0
          ? args.assignmentId.trim()
          : null;
      if (normalizedAssignmentId) {
        const priorRows = db
          .prepare(
            `SELECT references_json
             FROM orca_team_messages
             WHERE team_id = ?
               AND sender_session_id = ?
               AND channel_kind = 'peer'
               AND assignment_id = ?
               AND references_json IS NOT NULL`,
          )
          .all(args.teamId, args.senderSessionId, normalizedAssignmentId) as Array<{
          references_json: string | null;
        }>;
        for (const prior of priorRows) {
          const priorRefs = parseReferences(prior.references_json);
          inheritedSettlement = mergeLeadAssignmentSettlement(
            inheritedSettlement,
            priorRefs?.leadAssignmentSettlement,
          );
          inheritedReportCoverage = mergeLeadAssignmentReportCoverage(
            inheritedReportCoverage,
            priorRefs?.leadAssignmentReportCoverage,
          );
        }
      }

      const referencesJson = encodeReferences({
        ...(replyToMessageIds.length ? { replyToMessageIds } : {}),
        ...(correctsMessageId ? { correctsMessageId } : {}),
        ...(inheritedSettlement ? { leadAssignmentSettlement: inheritedSettlement } : {}),
        ...(inheritedReportCoverage ? { leadAssignmentReportCoverage: inheritedReportCoverage } : {}),
      });
      const linkEpoch = Number(linkRow.link_epoch);
      const changeSeq = allocateTeamChangeSeq(args.teamId);
      db.prepare(
        `INSERT INTO orca_team_messages
          (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch,
           message_kind, expects_reply, references_json, assignment_id, body, delivery_mode,
           delivery_status, merged_into_message_id, error_code, error_message, void_notified_at,
           revision, change_seq, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'peer', ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, 1, ?, ?, ?)`,
      ).run(
        args.id,
        args.teamId,
        args.senderSessionId,
        args.recipientSessionId,
        requestId,
        linkEpoch,
        args.messageKind,
        args.expectsReply ? 1 : 0,
        referencesJson,
        args.assignmentId ?? null,
        args.body,
        args.deliveryMode,
        changeSeq,
        args.now,
        args.now,
      );
      const inserted = selectMessageById.get(args.id) as Record<string, unknown>;
      const record = toMessageRecord(inserted);
      return {
        ok: true,
        deduplicated: false,
        message: record,
        effectiveMessage: record,
        link: toLinkRecord(linkRow),
      };
    });
  }

  if (args.action === 'recordLeadReportAdoption') {
    return runImmediate(() => {
      const reportId = args.reportId.trim();
      if (!reportId || args.reporterSessionId === args.leadSessionId) {
        return { ok: false, errorCode: 'INVALID_ARGS', message: 'Valid reportId and distinct reporter/lead are required' };
      }
      const existingReportInTeam = db
        .prepare(
          `SELECT * FROM orca_team_messages WHERE team_id = ? AND channel_kind = 'lead_report' AND request_id = ? LIMIT 1`,
        )
        .get(args.teamId, reportId) as Record<string, unknown> | undefined;
      if (existingReportInTeam) {
        if (
          existingReportInTeam.sender_session_id !== args.reporterSessionId
          || existingReportInTeam.recipient_session_id !== args.leadSessionId
        ) {
          return {
            ok: false,
            errorCode: 'REQUEST_ID_CONFLICT',
            existingMessage: toMessageRecord(existingReportInTeam),
            message: 'Report ID is already used by another report in this team',
          };
        }
        return { ok: true, deduplicated: true, message: toMessageRecord(existingReportInTeam) };
      }
      const existing = selectMessageBySenderReq.get(args.teamId, args.reporterSessionId, reportId) as
        | Record<string, unknown>
        | undefined;
      if (existing) {
        return {
          ok: false,
          errorCode: 'REQUEST_ID_CONFLICT',
          existingMessage: toMessageRecord(existing),
          message: 'Report ID conflicts with an existing message record',
        };
      }

      const adoptedMessageIds = normalizeIdList(args.adoptedMessageIds);
      const correctsMessageId =
        typeof args.correctsMessageId === 'string' && args.correctsMessageId.trim().length > 0
          ? args.correctsMessageId.trim()
          : undefined;
      if (!adoptedMessageIds.length && !correctsMessageId) {
        return { ok: false, errorCode: 'INVALID_ARGS', message: 'Explicit adoptedMessageIds or correctsMessageId required' };
      }
      for (const adoptedId of adoptedMessageIds) {
        const refRow = selectMessageById.get(adoptedId) as Record<string, unknown> | undefined;
        if (
          !refRow
          || refRow.team_id !== args.teamId
          || (refRow.sender_session_id !== args.reporterSessionId && refRow.recipient_session_id !== args.reporterSessionId)
        ) {
          return {
            ok: false,
            errorCode: 'INVALID_REFERENCE',
            message: `Invalid adopted message reference ${adoptedId}`,
          };
        }
      }
      if (correctsMessageId) {
        const refRow = selectMessageById.get(correctsMessageId) as Record<string, unknown> | undefined;
        if (!refRow || refRow.team_id !== args.teamId || refRow.sender_session_id !== args.reporterSessionId) {
          return {
            ok: false,
            errorCode: 'INVALID_REFERENCE',
            message: `Invalid report correction reference ${correctsMessageId}`,
          };
        }
      }

      const referencesJson = encodeReferences({
        ...(adoptedMessageIds.length ? { adoptedMessageIds } : {}),
        ...(correctsMessageId ? { correctsMessageId } : {}),
      });
      const changeSeq = allocateTeamChangeSeq(args.teamId);
      db.prepare(
        `INSERT INTO orca_team_messages
          (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch,
           message_kind, expects_reply, references_json, assignment_id, body, delivery_mode,
           delivery_status, merged_into_message_id, error_code, error_message, void_notified_at,
           revision, change_seq, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'lead_report', NULL, 'report', 0, ?, NULL, ?, 'queue', 'recorded', NULL, NULL, NULL, NULL, 1, ?, ?, ?)`,
      ).run(
        args.id,
        args.teamId,
        args.reporterSessionId,
        args.leadSessionId,
        reportId,
        referencesJson,
        args.summary ?? '',
        changeSeq,
        args.now,
        args.now,
      );
      const inserted = selectMessageById.get(args.id) as Record<string, unknown>;
      return { ok: true, deduplicated: false, message: toMessageRecord(inserted) };
    });
  }

  if (args.action === 'finalizeDelivery') {
    return runImmediate(() => {
      const existing = selectMessageById.get(args.id) as Record<string, unknown> | undefined;
      if (!existing) {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'Team message not found' };
      }
      const cur = String(existing.delivery_status) as OrcaTeamMessageDeliveryStatus;
      const canPromoteFromVoidedOrUncertain =
        args.allowFromVoidedOrUncertain === true
        && (args.nextStatus === 'accepted' || args.nextStatus === 'delivered')
        && (cur === 'uncertain' || cur === 'voided_disconnected');
      const allowed =
        (cur === 'pending' && ['queued', 'accepted', 'delivered', 'uncertain', 'rejected'].includes(args.nextStatus))
        || (cur === 'queued' && ['accepted', 'delivered', 'uncertain', 'rejected'].includes(args.nextStatus))
        || (cur === 'accepted' && args.nextStatus === 'delivered')
        || canPromoteFromVoidedOrUncertain;
      const teamId = String(existing.team_id);
      let didUpdate = false;
      if (allowed) {
        const changeSeq = allocateTeamChangeSeq(teamId);
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = ?, error_code = ?, error_message = ?, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status = ?`,
        ).run(
          args.nextStatus,
          args.errorCode ?? null,
          args.errorMessage ?? null,
          changeSeq,
          args.now,
          args.id,
          cur,
        );
        didUpdate = true;
      }
      const syncMergedIds =
        (args.nextStatus === 'accepted' || args.nextStatus === 'delivered')
        && (didUpdate || cur === 'accepted' || cur === 'delivered')
          ? normalizeIdList(args.mergedMessageIds).filter((id) => id !== args.id)
          : [];
      const repointMergedDescendants = (targetSurvivorId: string, absorbedRootId: string, updatedAt: number): void => {
        const frontier: string[] = [absorbedRootId];
        const visited = new Set<string>([targetSurvivorId, absorbedRootId]);
        while (frontier.length > 0) {
          const parentId = frontier.shift()!;
          const children = db
            .prepare(`SELECT id FROM orca_team_messages WHERE merged_into_message_id = ? AND delivery_status = 'merged'`)
            .all(parentId) as Array<{ id?: unknown }>;
          for (const child of children) {
            const childId = String(child.id);
            if (visited.has(childId)) continue;
            visited.add(childId);
            const childSeq = allocateTeamChangeSeq(teamId);
            db.prepare(
              `UPDATE orca_team_messages SET merged_into_message_id = ?, change_seq = ?, updated_at = ? WHERE id = ? AND delivery_status = 'merged'`,
            ).run(targetSurvivorId, childSeq, updatedAt, childId);
            frontier.push(childId);
          }
        }
      };
      for (const absorbedId of syncMergedIds) {
        const target = selectMessageById.get(absorbedId) as Record<string, unknown> | undefined;
        if (
          !target
          || target.team_id !== existing.team_id
          || target.channel_kind !== 'peer'
          || target.sender_session_id !== existing.sender_session_id
          || target.recipient_session_id !== existing.recipient_session_id
          || (target.delivery_status !== 'pending'
            && target.delivery_status !== 'queued'
            && target.delivery_status !== 'voided_disconnected')
        ) {
          continue;
        }
        const absorbedSeq = allocateTeamChangeSeq(teamId);
        const res = db
          .prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'merged', merged_into_message_id = ?, error_code = NULL, error_message = NULL,
                 revision = revision + 1, change_seq = ?, updated_at = ?
             WHERE id = ? AND team_id = ? AND channel_kind = 'peer'
               AND sender_session_id = ? AND recipient_session_id = ?
               AND delivery_status IN ('pending', 'queued', 'voided_disconnected')`,
          )
          .run(
            args.id,
            absorbedSeq,
            args.now,
            absorbedId,
            teamId,
            String(existing.sender_session_id),
            String(existing.recipient_session_id),
          );
        if (res.changes > 0) {
          repointMergedDescendants(args.id, absorbedId, args.now);
          didUpdate = true;
        }
      }
      const updated = selectMessageById.get(args.id) as Record<string, unknown>;
      return { ok: true, updated: didUpdate, message: toMessageRecord(updated) };
    });
  }

  if (args.action === 'claimForDequeue') {
    return runImmediate(() => {
      const row = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
      if (!row) {
        return { ok: false, errorCode: 'NOT_FOUND', action: 'discard', message: 'Peer message not found' };
      }
      if (args.teamId && row.team_id !== args.teamId) {
        return { ok: false, errorCode: 'TEAM_MISMATCH', action: 'discard', message: 'Team mismatch', record: toMessageRecord(row) };
      }
      if (row.channel_kind !== 'peer') {
        return { ok: false, errorCode: 'INVALID_CHANNEL', action: 'discard', message: 'Not a peer message', record: toMessageRecord(row) };
      }
      const status = String(row.delivery_status) as OrcaTeamMessageDeliveryStatus;
      if (status === 'voided_disconnected') {
        return { ok: false, errorCode: 'LINK_DISCONNECTED', action: 'discard', message: 'Message voided after disconnect', record: toMessageRecord(row) };
      }
      if (status === 'cancelled') {
        return { ok: false, errorCode: 'CANCELLED', action: 'discard', message: 'Message was cancelled', record: toMessageRecord(row) };
      }
      if (status === 'merged') {
        return { ok: false, errorCode: 'MERGED', action: 'discard', message: 'Message was merged into another message', record: toMessageRecord(row) };
      }
      const reclaimedAcceptedSteer =
        status === 'accepted'
        && args.allowReclaimedSteer === true
        && !hasConfirmedPeerHandoffReceipt(String(row.recipient_session_id), args.messageId);
      if ((status === 'accepted' && !reclaimedAcceptedSteer) || status === 'delivered') {
        return { ok: false, errorCode: 'ALREADY_DELIVERED', action: 'discard', message: 'Message already handed off', record: toMessageRecord(row) };
      }
      if (status !== 'pending' && status !== 'queued' && !reclaimedAcceptedSteer) {
        return { ok: false, errorCode: 'NOT_ELIGIBLE', action: 'discard', message: `Message in status ${status} cannot be dequeued`, record: toMessageRecord(row) };
      }
      if (!reclaimedAcceptedSteer && hasConfirmedPeerHandoffReceipt(String(row.recipient_session_id), args.messageId)) {
        const promoted = promoteConfirmedHandoffRow(row, args.now);
        return {
          ok: false,
          errorCode: 'ALREADY_DELIVERED',
          action: 'discard',
          message: 'Message already handed off',
          record: toMessageRecord(promoted),
        };
      }

      const memberCheck = checkActiveTeamAndMembers(
        String(row.team_id),
        String(row.sender_session_id),
        String(row.recipient_session_id),
      );
      if (!memberCheck.ok) {
        const changeSeq = allocateTeamChangeSeq(String(row.team_id));
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'voided_disconnected', error_code = ?,
               error_message = ?,
               revision = revision + 1, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued', 'accepted')`,
        ).run(memberCheck.errorCode, memberCheck.message, changeSeq, args.now, args.messageId);
        const voided = selectMessageById.get(args.messageId) as Record<string, unknown>;
        return {
          ok: false,
          errorCode: memberCheck.errorCode,
          action: 'discard',
          message: memberCheck.message,
          record: toMessageRecord(voided),
        };
      }

      const pair = orderPair(String(row.sender_session_id), String(row.recipient_session_id));
      const linkRow = pair
        ? (selectLinkByPair.get(String(row.team_id), pair[0], pair[1]) as Record<string, unknown> | undefined)
        : undefined;
      const activeEpoch = linkRow && linkRow.status === 'active' ? Number(linkRow.link_epoch) : null;
      const rowEpoch = row.link_epoch === null ? null : Number(row.link_epoch);
      if (
        activeEpoch === null
        || rowEpoch !== activeEpoch
        || (args.expectedLinkEpoch !== undefined && args.expectedLinkEpoch !== activeEpoch)
      ) {
        const changeSeq = allocateTeamChangeSeq(String(row.team_id));
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'voided_disconnected', error_code = 'LINK_EPOCH_MISMATCH',
               error_message = 'Peer link inactive or epoch changed before dequeue',
               revision = revision + 1, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued', 'accepted')`,
        ).run(changeSeq, args.now, args.messageId);
        const voided = selectMessageById.get(args.messageId) as Record<string, unknown>;
        return {
          ok: false,
          errorCode: 'LINK_EPOCH_MISMATCH',
          action: 'discard',
          message: 'Peer link inactive or epoch mismatched',
          record: toMessageRecord(voided),
        };
      }

      const dbMerged = db
        .prepare(`SELECT * FROM orca_team_messages WHERE merged_into_message_id = ?`)
        .all(args.messageId) as Record<string, unknown>[];
      const constituentIds = new Set<string>(dbMerged.map((r) => String(r.id)));
      for (const extraId of normalizeIdList(args.mergedMessageIds)) {
        if (extraId !== args.messageId) constituentIds.add(extraId);
      }
      const constituentRows: Record<string, unknown>[] = [];
      const liveRootIds = new Set<string>([args.messageId]);
      const unmergedRows: Record<string, unknown>[] = [];
      for (const constituentId of constituentIds) {
        const cRow = selectMessageById.get(constituentId) as Record<string, unknown> | undefined;
        if (
          !cRow
          || cRow.team_id !== row.team_id
          || cRow.channel_kind !== 'peer'
          || cRow.sender_session_id !== row.sender_session_id
          || cRow.recipient_session_id !== row.recipient_session_id
          || Number(cRow.link_epoch) !== activeEpoch
        ) {
          return {
            ok: false,
            errorCode: 'LINK_EPOCH_MISMATCH',
            action: 'discard',
            message: `Constituent peer message ${constituentId} failed link epoch check`,
            record: toMessageRecord(row),
          };
        }
        constituentRows.push(cRow);
        if (cRow.delivery_status === 'queued' || cRow.delivery_status === 'pending') {
          liveRootIds.add(constituentId);
          unmergedRows.push(cRow);
        }
      }
      const reparentRowsById = new Map<string, Record<string, unknown>>();
      for (const cRow of constituentRows) {
        const cId = String(cRow.id);
        if (liveRootIds.has(cId)) continue;
        if (cRow.delivery_status !== 'merged') {
          return {
            ok: false,
            errorCode: 'MERGE_STATE_CONFLICT',
            action: 'discard',
            message: `Constituent peer message ${cId} is in status ${String(cRow.delivery_status)}`,
            record: toMessageRecord(row),
          };
        }
        let cursor: Record<string, unknown> = cRow;
        const seen = new Set<string>([cId]);
        let verifiedOwnerId: string | null = null;
        for (let hop = 0; hop < 16; hop += 1) {
          const nextId = typeof cursor.merged_into_message_id === 'string' ? cursor.merged_into_message_id : '';
          if (!nextId || seen.has(nextId)) break;
          seen.add(nextId);
          if (nextId === args.messageId) {
            verifiedOwnerId = nextId;
            break;
          }
          const nextRow = selectMessageById.get(nextId) as Record<string, unknown> | undefined;
          if (
            !nextRow
            || nextRow.team_id !== row.team_id
            || nextRow.channel_kind !== 'peer'
            || nextRow.sender_session_id !== row.sender_session_id
            || nextRow.recipient_session_id !== row.recipient_session_id
            || Number(nextRow.link_epoch) !== activeEpoch
          ) {
            break;
          }
          if (liveRootIds.has(nextId)) {
            verifiedOwnerId = nextId;
            break;
          }
          if (nextRow.delivery_status !== 'merged') break;
          cursor = nextRow;
        }
        if (!verifiedOwnerId) {
          return {
            ok: false,
            errorCode: 'MERGE_STATE_CONFLICT',
            action: 'discard',
            message: `Constituent peer message ${cId} belongs to an unrelated merge batch`,
            record: toMessageRecord(row),
          };
        }
        if (cRow.merged_into_message_id !== args.messageId) {
          reparentRowsById.set(cId, cRow);
        }
      }
      const childFrontier: string[] = unmergedRows.map((r) => String(r.id));
      const visitedChildren = new Set<string>([args.messageId, ...childFrontier]);
      while (childFrontier.length > 0) {
        const parentId = childFrontier.shift()!;
        const dbChildren = db
          .prepare(`SELECT * FROM orca_team_messages WHERE merged_into_message_id = ?`)
          .all(parentId) as Record<string, unknown>[];
        for (const childRow of dbChildren) {
          const childId = String(childRow.id);
          if (visitedChildren.has(childId)) continue;
          visitedChildren.add(childId);
          if (
            childRow.team_id !== row.team_id
            || childRow.channel_kind !== 'peer'
            || childRow.sender_session_id !== row.sender_session_id
            || childRow.recipient_session_id !== row.recipient_session_id
            || Number(childRow.link_epoch) !== activeEpoch
          ) {
            return {
              ok: false,
              errorCode: 'LINK_EPOCH_MISMATCH',
              action: 'discard',
              message: `Constituent peer message ${childId} failed link epoch check`,
              record: toMessageRecord(row),
            };
          }
          if (childRow.delivery_status !== 'merged') {
            return {
              ok: false,
              errorCode: 'MERGE_STATE_CONFLICT',
              action: 'discard',
              message: `Constituent peer message ${childId} is in status ${String(childRow.delivery_status)}`,
              record: toMessageRecord(row),
            };
          }
          reparentRowsById.set(childId, childRow);
          childFrontier.push(childId);
        }
      }
      if (unmergedRows.length > 0 || reparentRowsById.size > 0) {
        const baselineExpectsReply = Number(row.expects_reply);
        const baselineAssignmentId = typeof row.assignment_id === 'string' ? row.assignment_id.trim() : '';
        const rowsToCheck = [row, ...unmergedRows, ...reparentRowsById.values()];
        for (const r of rowsToCheck) {
          const rowAssignmentId = typeof r.assignment_id === 'string' ? r.assignment_id.trim() : '';
          if (rowAssignmentId !== baselineAssignmentId) {
            return {
              ok: false,
              errorCode: 'INDEPENDENT_ASSIGNMENT',
              action: 'discard',
              message: 'Messages from different assignments cannot be merged',
              record: toMessageRecord(row),
            };
          }
          const refs = parseReferences(r.references_json);
          if (
            r.message_kind === 'reply'
            || r.message_kind === 'correction'
            || Boolean(refs?.replyToMessageIds?.length)
            || Boolean(refs?.correctsMessageId)
          ) {
            return {
              ok: false,
              errorCode: 'SPECIAL_MESSAGE_KIND',
              action: 'discard',
              message: 'Replies and corrections cannot be merged',
              record: toMessageRecord(row),
            };
          }
          if (Number(r.expects_reply) !== baselineExpectsReply) {
            return {
              ok: false,
              errorCode: 'EXPECTS_REPLY_MISMATCH',
              action: 'discard',
              message: 'Merged messages must agree on expectsReply',
              record: toMessageRecord(row),
            };
          }
        }
        const claimTeamId = String(row.team_id);
        const trimmedMergedBody = typeof args.mergedBody === 'string' ? args.mergedBody.trim() : '';
        if (unmergedRows.length > 0 && trimmedMergedBody.length > 0) {
          const bodySeq = allocateTeamChangeSeq(claimTeamId);
          db.prepare(
            `UPDATE orca_team_messages SET body = ?, revision = revision + 1, change_seq = ?, updated_at = ? WHERE id = ?`,
          ).run(trimmedMergedBody, bodySeq, args.now, args.messageId);
        }
        for (const cRow of unmergedRows) {
          const constituentId = String(cRow.id);
          const mergedSeq = allocateTeamChangeSeq(claimTeamId);
          db.prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'merged', merged_into_message_id = ?, revision = revision + 1, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
          ).run(args.messageId, mergedSeq, args.now, constituentId);
        }
        for (const reparentId of reparentRowsById.keys()) {
          const reparentSeq = allocateTeamChangeSeq(claimTeamId);
          db.prepare(
            `UPDATE orca_team_messages SET merged_into_message_id = ?, change_seq = ?, updated_at = ? WHERE id = ? AND delivery_status = 'merged'`,
          ).run(args.messageId, reparentSeq, args.now, reparentId);
        }
      }

      if (args.markAccepted !== false) {
        const acceptSeq = allocateTeamChangeSeq(String(row.team_id));
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'accepted', change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
        ).run(acceptSeq, args.now, args.messageId);
      } else if (reclaimedAcceptedSteer) {
        const revertSeq = allocateTeamChangeSeq(String(row.team_id));
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'queued', error_code = NULL, error_message = NULL, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status = 'accepted'`,
        ).run(revertSeq, args.now, args.messageId);
      }
      const claimed = selectMessageById.get(args.messageId) as Record<string, unknown>;
      return {
        ok: true,
        action: 'allow',
        message: toMessageRecord(claimed),
        link: toLinkRecord(linkRow!),
      };
    });
  }

  if (args.action === 'reclaimUnconsumedSteer') {
    return runImmediate(() => {
      const row = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
      if (!row || row.channel_kind !== 'peer') {
        return { ok: true, updated: false };
      }
      if (String(row.delivery_status) !== 'accepted') {
        return { ok: true, updated: false, message: toMessageRecord(row) };
      }
      if (hasConfirmedPeerHandoffReceipt(String(row.recipient_session_id), args.messageId)) {
        return { ok: true, updated: false, message: toMessageRecord(row) };
      }
      const changeSeq = allocateTeamChangeSeq(String(row.team_id));
      const res = db
        .prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'queued', error_code = NULL, error_message = NULL, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status = 'accepted'`,
        )
        .run(changeSeq, args.now, args.messageId);
      const updated = selectMessageById.get(args.messageId) as Record<string, unknown>;
      return { ok: true, updated: res.changes > 0, message: toMessageRecord(updated) };
    });
  }

  if (args.action === 'inspectPeerQueueItems') {
    const runInspect = () => {
      const ids = normalizeIdList(args.messageIds);
      const items: Array<{
        id: string;
        state: 'actionable' | 'voided' | 'settled' | 'uncertain' | 'missing';
        message: OrcaTeamMessageRecord | null;
        activeLinkEpoch: number | null;
      }> = [];
      for (const id of ids) {
        const row = selectMessageById.get(id) as Record<string, unknown> | undefined;
        if (!row) {
          items.push({ id, state: 'missing', message: null, activeLinkEpoch: null });
          continue;
        }
        const pair = orderPair(String(row.sender_session_id), String(row.recipient_session_id));
        const linkRow = pair
          ? (selectLinkByPair.get(String(row.team_id), pair[0], pair[1]) as Record<string, unknown> | undefined)
          : undefined;
        const activeEpoch = linkRow && linkRow.status === 'active' ? Number(linkRow.link_epoch) : null;
        const status = String(row.delivery_status) as OrcaTeamMessageDeliveryStatus;
        if (status === 'voided_disconnected') {
          items.push({ id, state: 'voided', message: toMessageRecord(row), activeLinkEpoch: activeEpoch });
          continue;
        }
        if (status === 'uncertain') {
          items.push({ id, state: 'uncertain', message: toMessageRecord(row), activeLinkEpoch: activeEpoch });
          continue;
        }
        if (status !== 'pending' && status !== 'queued') {
          items.push({ id, state: 'settled', message: toMessageRecord(row), activeLinkEpoch: activeEpoch });
          continue;
        }
        if (hasConfirmedPeerHandoffReceipt(String(row.recipient_session_id), id)) {
          if (args.voidStale) {
            const promoted = promoteConfirmedHandoffRow(row, args.now);
            items.push({ id, state: 'settled', message: toMessageRecord(promoted), activeLinkEpoch: activeEpoch });
          } else {
            items.push({
              id,
              state: 'settled',
              message: { ...toMessageRecord(row), deliveryStatus: 'accepted' },
              activeLinkEpoch: activeEpoch,
            });
          }
          continue;
        }
        const memberCheck = checkActiveTeamAndMembers(
          String(row.team_id),
          String(row.sender_session_id),
          String(row.recipient_session_id),
        );
        const rowEpoch = row.link_epoch === null ? null : Number(row.link_epoch);
        const dbMerged = db
          .prepare(`SELECT link_epoch FROM orca_team_messages WHERE merged_into_message_id = ?`)
          .all(id) as Array<{ link_epoch: number | null }>;
        const allMatch =
          memberCheck.ok
          && activeEpoch !== null
          && rowEpoch === activeEpoch
          && dbMerged.every((m) => m.link_epoch === activeEpoch);
        if (allMatch) {
          items.push({ id, state: 'actionable', message: toMessageRecord(row), activeLinkEpoch: activeEpoch });
          continue;
        }
        if (args.voidStale) {
          const voidCode = !memberCheck.ok ? memberCheck.errorCode : 'LINK_EPOCH_MISMATCH';
          const voidMsg = !memberCheck.ok ? memberCheck.message : 'Peer link inactive or epoch changed during restore';
          const changeSeq = allocateTeamChangeSeq(String(row.team_id));
          db.prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'voided_disconnected', error_code = ?,
                 error_message = ?,
                 revision = revision + 1, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
          ).run(voidCode, voidMsg, changeSeq, args.now, id);
          const voided = selectMessageById.get(id) as Record<string, unknown>;
          items.push({ id, state: 'voided', message: toMessageRecord(voided), activeLinkEpoch: activeEpoch });
        } else {
          items.push({ id, state: 'voided', message: toMessageRecord(row), activeLinkEpoch: activeEpoch });
        }
      }
      return { ok: true as const, items };
    };
    return args.voidStale ? runImmediate(runInspect) : runInspect();
  }

  if (args.action === 'editMessage') {
    return runImmediate(() => {
      const body = args.body.trim();
      if (!body) return { ok: false, errorCode: 'EMPTY_MESSAGE', message: 'Edited body cannot be empty' };
      const row = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
      if (!row || row.team_id !== args.teamId || row.channel_kind !== 'peer') {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'Peer message not found' };
      }
      if (row.sender_session_id !== args.callerSessionId) {
        return { ok: false, errorCode: 'NOT_AUTHORIZED', message: 'Only original sender can edit this message' };
      }
      const status = String(row.delivery_status) as OrcaTeamMessageDeliveryStatus;
      if (status === 'accepted' || status === 'delivered') {
        return { ok: false, errorCode: 'ALREADY_DELIVERED', message: 'Message has already been handed off', record: toMessageRecord(row) };
      }
      if (status === 'uncertain') {
        return { ok: false, errorCode: 'UNCERTAIN_LOCKED', message: 'Uncertain delivery cannot be edited', record: toMessageRecord(row) };
      }
      if (status !== 'queued') {
        return { ok: false, errorCode: 'NOT_QUEUED', message: `Message in status ${status} cannot be edited`, record: toMessageRecord(row) };
      }
      if (args.expectedRevision !== undefined && Number(row.revision) !== args.expectedRevision) {
        return { ok: false, errorCode: 'REVISION_CONFLICT', message: 'Message revision changed concurrently', record: toMessageRecord(row) };
      }
      const memberCheck = checkActiveTeamAndMembers(
        args.teamId,
        String(row.sender_session_id),
        String(row.recipient_session_id),
      );
      if (!memberCheck.ok) {
        return { ok: false, errorCode: memberCheck.errorCode, message: memberCheck.message, record: toMessageRecord(row) };
      }
      const pair = orderPair(String(row.sender_session_id), String(row.recipient_session_id));
      const linkRow = pair
        ? (selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown> | undefined)
        : undefined;
      if (!linkRow || linkRow.status !== 'active' || Number(linkRow.link_epoch) !== Number(row.link_epoch)) {
        return { ok: false, errorCode: 'LINK_DISCONNECTED', message: 'Peer link is no longer active at message epoch', record: toMessageRecord(row) };
      }
      const editChangeSeq = allocateTeamChangeSeq(args.teamId);
      const changed = db
        .prepare(
          `UPDATE orca_team_messages
           SET body = ?, revision = revision + 1, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status = 'queued' AND revision = ?`,
        )
        .run(body, editChangeSeq, args.now, args.messageId, Number(row.revision));
      if (changed.changes !== 1) {
        return { ok: false, errorCode: 'REVISION_CONFLICT', message: 'Concurrent message mutation prevented edit' };
      }
      const updated = selectMessageById.get(args.messageId) as Record<string, unknown>;
      return { ok: true, message: toMessageRecord(updated) };
    });
  }

  if (args.action === 'cancelMessage') {
    return runImmediate(() => {
      const row = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
      if (!row || row.team_id !== args.teamId || row.channel_kind !== 'peer') {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'Peer message not found' };
      }
      if (row.sender_session_id !== args.callerSessionId) {
        return { ok: false, errorCode: 'NOT_AUTHORIZED', message: 'Only original sender can cancel this message' };
      }
      const status = String(row.delivery_status) as OrcaTeamMessageDeliveryStatus;
      if (status === 'accepted' || status === 'delivered') {
        return { ok: false, errorCode: 'ALREADY_DELIVERED', message: 'Message has already been handed off', record: toMessageRecord(row) };
      }
      if (status === 'uncertain') {
        return { ok: false, errorCode: 'UNCERTAIN_LOCKED', message: 'Uncertain delivery cannot be cancelled', record: toMessageRecord(row) };
      }
      if (status !== 'queued') {
        return { ok: false, errorCode: 'NOT_QUEUED', message: `Message in status ${status} cannot be cancelled`, record: toMessageRecord(row) };
      }
      const memberCheck = checkActiveTeamAndMembers(
        args.teamId,
        String(row.sender_session_id),
        String(row.recipient_session_id),
      );
      if (!memberCheck.ok) {
        return { ok: false, errorCode: memberCheck.errorCode, message: memberCheck.message, record: toMessageRecord(row) };
      }
      const cancelChangeSeq = allocateTeamChangeSeq(args.teamId);
      const changed = db
        .prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'cancelled', change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status = 'queued'`,
        )
        .run(cancelChangeSeq, args.now, args.messageId);
      if (changed.changes !== 1) {
        return { ok: false, errorCode: 'REVISION_CONFLICT', message: 'Concurrent mutation prevented cancel' };
      }
      const updated = selectMessageById.get(args.messageId) as Record<string, unknown>;
      return { ok: true, message: toMessageRecord(updated) };
    });
  }

  if (args.action === 'mergeMessages') {
    return runImmediate(() => {
      const mergedBody = args.mergedBody.trim();
      if (!mergedBody) return { ok: false, errorCode: 'EMPTY_MESSAGE', message: 'Merged body cannot be empty' };
      const absorbedIds = normalizeIdList(args.absorbedMessageIds).filter((id) => id !== args.survivorMessageId);
      if (absorbedIds.length === 0) {
        return { ok: false, errorCode: 'TOO_FEW_ITEMS', message: 'At least two messages are required for merge' };
      }
      const survivor = selectMessageById.get(args.survivorMessageId) as Record<string, unknown> | undefined;
      if (!survivor || survivor.team_id !== args.teamId || survivor.channel_kind !== 'peer') {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'Survivor message not found' };
      }
      if (survivor.sender_session_id !== args.callerSessionId) {
        return { ok: false, errorCode: 'NOT_AUTHORIZED', message: 'Only original sender can merge messages' };
      }
      if (survivor.delivery_status !== 'queued' && !(args.allowAlreadyMerged && survivor.delivery_status === 'pending')) {
        return { ok: false, errorCode: 'NOT_QUEUED', message: 'Survivor message is not queued', record: toMessageRecord(survivor) };
      }

      const memberCheck = checkActiveTeamAndMembers(
        args.teamId,
        String(survivor.sender_session_id),
        String(survivor.recipient_session_id),
      );
      if (!memberCheck.ok) {
        return { ok: false, errorCode: memberCheck.errorCode, message: memberCheck.message, record: toMessageRecord(survivor) };
      }

      const pair = orderPair(String(survivor.sender_session_id), String(survivor.recipient_session_id));
      const linkRow = pair
        ? (selectLinkByPair.get(args.teamId, pair[0], pair[1]) as Record<string, unknown> | undefined)
        : undefined;
      if (!linkRow || linkRow.status !== 'active') {
        return { ok: false, errorCode: 'LINK_DISCONNECTED', message: 'Peer link is not active' };
      }
      const activeEpoch = Number(linkRow.link_epoch);

      const allRows: Record<string, unknown>[] = [survivor];
      for (const absorbedId of absorbedIds) {
        const aRow = selectMessageById.get(absorbedId) as Record<string, unknown> | undefined;
        if (!aRow || aRow.team_id !== args.teamId || aRow.channel_kind !== 'peer') {
          return { ok: false, errorCode: 'NOT_FOUND', message: `Message ${absorbedId} not found` };
        }
        allRows.push(aRow);
      }

      const baselineExpectsReply = Number(survivor.expects_reply);
      const baselineAssignmentId = typeof survivor.assignment_id === 'string' ? survivor.assignment_id.trim() : '';
      const validateMergeCandidateRow = (
        r: Record<string, unknown>,
      ): { ok: true } | { ok: false; errorCode: string; message: string } => {
        if (r.sender_session_id !== args.callerSessionId || r.recipient_session_id !== survivor.recipient_session_id) {
          return { ok: false, errorCode: 'SENDER_MISMATCH', message: 'All merged messages must share sender and recipient' };
        }
        if (Number(r.link_epoch) !== activeEpoch) {
          return { ok: false, errorCode: 'LINK_EPOCH_MISMATCH', message: 'All merged messages must match current active link epoch' };
        }
        const rowAssignmentId = typeof r.assignment_id === 'string' ? r.assignment_id.trim() : '';
        if (rowAssignmentId !== baselineAssignmentId) {
          return { ok: false, errorCode: 'INDEPENDENT_ASSIGNMENT', message: 'Messages from different assignments cannot be merged' };
        }
        const refs = parseReferences(r.references_json);
        if (
          r.message_kind === 'reply'
          || r.message_kind === 'correction'
          || Boolean(refs?.replyToMessageIds?.length)
          || Boolean(refs?.correctsMessageId)
        ) {
          return { ok: false, errorCode: 'SPECIAL_MESSAGE_KIND', message: 'Replies and corrections cannot be merged' };
        }
        if (Number(r.expects_reply) !== baselineExpectsReply) {
          return { ok: false, errorCode: 'EXPECTS_REPLY_MISMATCH', message: 'Merged messages must agree on expectsReply' };
        }
        return { ok: true };
      };

      const liveRootIds = new Set<string>([args.survivorMessageId]);
      const unmergedAbsorbedIds: string[] = [];
      for (let i = 0; i < allRows.length; i += 1) {
        const r = allRows[i]!;
        const check = validateMergeCandidateRow(r);
        if (!check.ok) return check;
        if (i > 0) {
          const isLiveRoot =
            r.delivery_status === 'queued'
            || (args.allowAlreadyMerged === true && r.delivery_status === 'pending');
          if (isLiveRoot) {
            const id = String(r.id);
            liveRootIds.add(id);
            unmergedAbsorbedIds.push(id);
          }
        }
      }

      const reparentIds = new Set<string>();
      for (let i = 1; i < allRows.length; i += 1) {
        const r = allRows[i]!;
        const rId = String(r.id);
        if (liveRootIds.has(rId)) continue;
        if (r.delivery_status !== 'merged') {
          return { ok: false, errorCode: 'NOT_QUEUED', message: `Absorbed message ${rId} is not queued` };
        }
        let cursor: Record<string, unknown> = r;
        const seen = new Set<string>([rId]);
        let verifiedOwnerId: string | null = null;
        for (let hop = 0; hop < 16; hop += 1) {
          const nextId = typeof cursor.merged_into_message_id === 'string' ? cursor.merged_into_message_id : '';
          if (!nextId || seen.has(nextId)) break;
          seen.add(nextId);
          if (nextId === args.survivorMessageId) {
            verifiedOwnerId = nextId;
            break;
          }
          const nextRow = selectMessageById.get(nextId) as Record<string, unknown> | undefined;
          if (!nextRow || nextRow.team_id !== args.teamId || nextRow.channel_kind !== 'peer') break;
          if (!validateMergeCandidateRow(nextRow).ok) break;
          if (liveRootIds.has(nextId)) {
            verifiedOwnerId = nextId;
            break;
          }
          if (nextRow.delivery_status !== 'merged') break;
          cursor = nextRow;
        }
        if (!verifiedOwnerId) {
          return { ok: false, errorCode: 'NOT_QUEUED', message: `Absorbed message ${rId} is not queued` };
        }
        if (r.merged_into_message_id !== args.survivorMessageId) {
          reparentIds.add(rId);
        }
      }

      const childFrontier: string[] = [...unmergedAbsorbedIds];
      const visitedChildren = new Set<string>([args.survivorMessageId, ...unmergedAbsorbedIds]);
      while (childFrontier.length > 0) {
        const parentId = childFrontier.shift()!;
        const dbChildren = db
          .prepare(`SELECT * FROM orca_team_messages WHERE merged_into_message_id = ?`)
          .all(parentId) as Record<string, unknown>[];
        for (const childRow of dbChildren) {
          const childId = String(childRow.id);
          if (visitedChildren.has(childId)) continue;
          visitedChildren.add(childId);
          if (childRow.team_id !== args.teamId || childRow.channel_kind !== 'peer') {
            return { ok: false, errorCode: 'NOT_FOUND', message: `Message ${childId} not found` };
          }
          const check = validateMergeCandidateRow(childRow);
          if (!check.ok) return check;
          if (childRow.delivery_status !== 'merged') {
            return { ok: false, errorCode: 'NOT_QUEUED', message: `Absorbed message ${childId} is not queued` };
          }
          reparentIds.add(childId);
          childFrontier.push(childId);
        }
      }

      if (unmergedAbsorbedIds.length === 0) {
        if (!args.allowAlreadyMerged) {
          return { ok: false, errorCode: 'NOT_QUEUED', message: 'No unmerged queued messages to merge' };
        }
        for (const reparentId of reparentIds) {
          const reparentSeq = allocateTeamChangeSeq(args.teamId);
          db.prepare(
            `UPDATE orca_team_messages SET merged_into_message_id = ?, change_seq = ?, updated_at = ? WHERE id = ? AND delivery_status = 'merged'`,
          ).run(args.survivorMessageId, reparentSeq, args.now, reparentId);
        }
        const refreshedAbsorbed: OrcaTeamMessageRecord[] = absorbedIds.map((absorbedId) =>
          toMessageRecord(selectMessageById.get(absorbedId) as Record<string, unknown>),
        );
        return {
          ok: true,
          survivor: toMessageRecord(survivor),
          absorbed: refreshedAbsorbed,
        };
      }

      if (unmergedAbsorbedIds.length === 0) {
        if (!args.allowAlreadyMerged) {
          return { ok: false, errorCode: 'NOT_QUEUED', message: 'No unmerged queued messages to merge' };
        }
        for (const reparentId of reparentIds) {
          const reparentSeq = allocateTeamChangeSeq(args.teamId);
          db.prepare(
            `UPDATE orca_team_messages SET merged_into_message_id = ?, change_seq = ?, updated_at = ? WHERE id = ? AND delivery_status = 'merged'`,
          ).run(args.survivorMessageId, reparentSeq, args.now, reparentId);
        }
        const refreshedAbsorbed: OrcaTeamMessageRecord[] = absorbedIds.map((absorbedId) =>
          toMessageRecord(selectMessageById.get(absorbedId) as Record<string, unknown>),
        );
        return {
          ok: true,
          survivor: toMessageRecord(survivor),
          absorbed: refreshedAbsorbed,
        };
      }

      const survivorSeq = allocateTeamChangeSeq(args.teamId);
      db.prepare(
        `UPDATE orca_team_messages SET body = ?, revision = revision + 1, change_seq = ?, updated_at = ? WHERE id = ?`,
      ).run(mergedBody, survivorSeq, args.now, args.survivorMessageId);

      for (const absorbedId of unmergedAbsorbedIds) {
        const absorbedSeq = allocateTeamChangeSeq(args.teamId);
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'merged', merged_into_message_id = ?, revision = revision + 1, change_seq = ?, updated_at = ?
           WHERE id = ?`,
        ).run(args.survivorMessageId, absorbedSeq, args.now, absorbedId);
      }
      for (const reparentId of reparentIds) {
        const reparentSeq = allocateTeamChangeSeq(args.teamId);
        db.prepare(
          `UPDATE orca_team_messages SET merged_into_message_id = ?, change_seq = ?, updated_at = ? WHERE id = ? AND delivery_status = 'merged'`,
        ).run(args.survivorMessageId, reparentSeq, args.now, reparentId);
      }
      const updatedAbsorbed: OrcaTeamMessageRecord[] = absorbedIds.map((absorbedId) =>
        toMessageRecord(selectMessageById.get(absorbedId) as Record<string, unknown>),
      );
      const updatedSurvivor = selectMessageById.get(args.survivorMessageId) as Record<string, unknown>;
      return {
        ok: true,
        survivor: toMessageRecord(updatedSurvivor),
        absorbed: updatedAbsorbed,
      };
    });
  }

  if (args.action === 'markVoidNotified') {
    return runImmediate(() => {
      const ids = normalizeIdList(args.messageIds);
      const claimedIds: string[] = [];
      const claimedMessages: OrcaTeamMessageRecord[] = [];
      for (const id of ids) {
        const existingRow = selectMessageById.get(id) as Record<string, unknown> | undefined;
        if (
          !existingRow
          || existingRow.delivery_status !== 'voided_disconnected'
          || existingRow.void_notified_at !== null
        ) {
          continue;
        }
        const changeSeq = allocateTeamChangeSeq(String(existingRow.team_id));
        const res = db
          .prepare(
            `UPDATE orca_team_messages
             SET void_notified_at = ?, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL`,
          )
          .run(args.now, changeSeq, args.now, id);
        if (res.changes === 1) {
          claimedIds.push(id);
          const row = selectMessageById.get(id) as Record<string, unknown>;
          claimedMessages.push(toMessageRecord(row));
        }
      }
      return { ok: true, claimedIds, claimedMessages };
    });
  }

  if (args.action === 'listPendingVoidNotices') {
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 500) : 200;
    const cursor = args.afterCursor;
    let rows: Record<string, unknown>[];
    if (args.teamId && cursor) {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer'
             AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(args.teamId, cursor.createdAt, cursor.createdAt, cursor.id, limit) as Record<string, unknown>[];
    } else if (args.teamId) {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer'
             AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(args.teamId, limit) as Record<string, unknown>[];
    } else if (cursor) {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE channel_kind = 'peer'
             AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(cursor.createdAt, cursor.createdAt, cursor.id, limit) as Record<string, unknown>[];
    } else {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE channel_kind = 'peer'
             AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[];
    }
    return { ok: true, messages: rows.map(toMessageRecord) };
  }

  if (args.action === 'markRemovedNotified') {
    return runImmediate(() => {
      const ids = normalizeIdList(args.messageIds);
      const claimedIds: string[] = [];
      const claimedMessages: OrcaTeamMessageRecord[] = [];
      for (const id of ids) {
        const existingRow = selectMessageById.get(id) as Record<string, unknown> | undefined;
        if (
          !existingRow
          || existingRow.delivery_status !== 'rejected'
          || existingRow.error_code !== 'DELIVERY_REMOVED'
          || existingRow.void_notified_at !== null
        ) {
          continue;
        }
        const changeSeq = allocateTeamChangeSeq(String(existingRow.team_id));
        const res = db
          .prepare(
            `UPDATE orca_team_messages
             SET void_notified_at = ?, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status = 'rejected' AND error_code = 'DELIVERY_REMOVED' AND void_notified_at IS NULL`,
          )
          .run(args.now, changeSeq, args.now, id);
        if (res.changes === 1) {
          claimedIds.push(id);
          const row = selectMessageById.get(id) as Record<string, unknown>;
          claimedMessages.push(toMessageRecord(row));
        }
      }
      return { ok: true, claimedIds, claimedMessages };
    });
  }

  if (args.action === 'listPendingRemovedNotices') {
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 500) : 200;
    const cursor = args.afterCursor;
    let rows: Record<string, unknown>[];
    if (args.teamId && cursor) {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer' AND expects_reply = 1
             AND delivery_status = 'rejected' AND error_code = 'DELIVERY_REMOVED' AND void_notified_at IS NULL
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(args.teamId, cursor.createdAt, cursor.createdAt, cursor.id, limit) as Record<string, unknown>[];
    } else if (args.teamId) {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer' AND expects_reply = 1
             AND delivery_status = 'rejected' AND error_code = 'DELIVERY_REMOVED' AND void_notified_at IS NULL
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(args.teamId, limit) as Record<string, unknown>[];
    } else if (cursor) {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE channel_kind = 'peer' AND expects_reply = 1
             AND delivery_status = 'rejected' AND error_code = 'DELIVERY_REMOVED' AND void_notified_at IS NULL
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(cursor.createdAt, cursor.createdAt, cursor.id, limit) as Record<string, unknown>[];
    } else {
      rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE channel_kind = 'peer' AND expects_reply = 1
             AND delivery_status = 'rejected' AND error_code = 'DELIVERY_REMOVED' AND void_notified_at IS NULL
           ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[];
    }
    return { ok: true, messages: rows.map(toMessageRecord) };
  }

  if (args.action === 'voidPendingForMember') {
    return runImmediate(() => {
      const excluded = new Set(normalizeIdList(args.excludeMessageIds));
      const confirmedQueued = new Set(normalizeIdList(args.confirmedQueuedMessageIds));
      const plainQueuedCache = new Map<string, Set<string>>();
      const disconnectedLinks = db.prepare(
        `UPDATE orca_team_links
         SET status = 'disconnected', link_epoch = link_epoch + 1, updated_at = ?
         WHERE team_id = ? AND status = 'active' AND (member_a_session_id = ? OR member_b_session_id = ?)`,
      ).run(args.now, args.teamId, args.memberSessionId, args.memberSessionId);
      const pendingRows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer'
             AND (sender_session_id = ? OR recipient_session_id = ?)
             AND delivery_status IN ('pending', 'queued')`,
        )
        .all(args.teamId, args.memberSessionId, args.memberSessionId) as Record<string, unknown>[];
      const voidedMessages: OrcaTeamMessageRecord[] = [];
      for (const row of pendingRows) {
        const voided = settleDisconnectOrArchiveRow(row, {
          excluded,
          confirmedQueued,
          plainQueuedCache,
          reasonCode: args.reasonCode,
          reasonMessage: args.reasonMessage,
          bumpRevision: true,
          now: args.now,
        });
        if (voided) voidedMessages.push(voided);
      }
      const hadMessageChanges = txMaxChangeSeqByTeam.has(args.teamId);
      if (disconnectedLinks.changes > 0 && !hadMessageChanges) {
        allocateTeamChangeSeq(args.teamId);
      }
      return {
        ok: true,
        voidedMessages,
        ...(hadMessageChanges ? { hasMessageChanges: true } : {}),
      };
    });
  }

  if (args.action === 'voidIfLinkStale') {
    return runImmediate(() => {
      const row = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
      if (!row || row.channel_kind !== 'peer') return { ok: true, message: null };
      const status = String(row.delivery_status);
      if (status !== 'pending' && status !== 'queued') return { ok: true, message: null };
      const recipientSessionId = String(row.recipient_session_id);
      if (hasConfirmedPeerHandoffReceipt(recipientSessionId, args.messageId)) {
        promoteConfirmedHandoffRow(row, args.now);
        return { ok: true, message: null };
      }
      const pair = orderPair(String(row.sender_session_id), recipientSessionId);
      if (!pair) return { ok: true, message: null };
      const link = selectLinkByPair.get(String(row.team_id), pair[0], pair[1]) as Record<string, unknown> | undefined;
      if (link && link.status === 'active' && Number(link.link_epoch) === Number(row.link_epoch)) {
        return { ok: true, message: null };
      }
      const voidChangeSeq = allocateTeamChangeSeq(String(row.team_id));
      db.prepare(
        `UPDATE orca_team_messages
         SET delivery_status = 'voided_disconnected', error_code = 'LINK_DISCONNECTED',
             error_message = 'Peer link was disconnected', change_seq = ?, updated_at = ?
         WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
      ).run(voidChangeSeq, args.now, args.messageId);
      const updated = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
      return { ok: true, message: updated ? toMessageRecord(updated) : null };
    });
  }

  if (args.action === 'listMessages') {
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 500) : 200;
    const summaryMaxChars =
      typeof args.summaryMaxChars === 'number' && args.summaryMaxChars > 0
        ? Math.min(Math.floor(args.summaryMaxChars), 2000)
        : null;
    const bodySelect = summaryMaxChars
      ? `CASE WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN '' ELSE substr(body, 1, ${summaryMaxChars * 2 + 16}) END AS body`
      : `CASE WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN '' ELSE body END AS body`;
    const cols =
      `id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, ` +
      `link_epoch, message_kind, expects_reply, references_json, assignment_id, ${bodySelect}, ` +
      `delivery_mode, delivery_status, merged_into_message_id, error_code, error_message, ` +
      `void_notified_at, revision, change_seq, created_at, updated_at`;
    let rows: Record<string, unknown>[];
    if (args.callerRole === 'lead') {
      rows = args.channelKind
        ? (db
            .prepare(
              `SELECT ${cols} FROM orca_team_messages WHERE team_id = ? AND channel_kind = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
            )
            .all(args.teamId, args.channelKind, limit) as Record<string, unknown>[])
        : (db
            .prepare(
              `SELECT ${cols} FROM orca_team_messages WHERE team_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
            )
            .all(args.teamId, limit) as Record<string, unknown>[]);
    } else {
      rows = args.channelKind
        ? (db
            .prepare(
              `SELECT ${cols} FROM orca_team_messages
               WHERE team_id = ? AND channel_kind = ? AND (sender_session_id = ? OR recipient_session_id = ?)
               ORDER BY created_at ASC, rowid ASC LIMIT ?`,
            )
            .all(args.teamId, args.channelKind, args.callerSessionId, args.callerSessionId, limit) as Record<string, unknown>[])
        : (db
            .prepare(
              `SELECT ${cols} FROM orca_team_messages
               WHERE team_id = ? AND (sender_session_id = ? OR recipient_session_id = ?)
               ORDER BY created_at ASC, rowid ASC LIMIT ?`,
            )
            .all(args.teamId, args.callerSessionId, args.callerSessionId, limit) as Record<string, unknown>[]);
    }
    const messages = rows.map((row) => {
      const rec = toMessageRecord(row);
      if (summaryMaxChars && rec.body.length > 0) {
        return { ...rec, body: formatBoundedSummaryText(rec.body, summaryMaxChars) };
      }
      return rec;
    });
    return { ok: true, messages };
  }

  if (args.action === 'recordReviewNoticeReceipt') {
    return runImmediate(() => {
      if (!VALID_REVIEW_RECEIPT_STATES.has(args.state)) {
        return { ok: false, errorCode: 'INVALID_RECEIPT_STATE', message: 'Unsupported review notice receipt state' };
      }
      const row = selectMessageById.get(args.reportMessageId) as Record<string, unknown> | undefined;
      if (!row || row.team_id !== args.teamId || row.channel_kind !== 'lead_report') {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'Lead report record not found' };
      }
      const correctionId = args.correctionId.trim();
      const clientId = args.clientId.trim();
      const targetSessionId = args.targetSessionId.trim();
      if (!correctionId || !clientId || !targetSessionId) {
        return { ok: false, errorCode: 'INVALID_ARGUMENT', message: 'Missing review notice receipt identifiers' };
      }
      const expectedTargetSessionId =
        args.recipient === 'lead'
          ? String(row.recipient_session_id)
          : String(row.sender_session_id);
      if (targetSessionId !== expectedTargetSessionId) {
        return {
          ok: false,
          errorCode: 'TARGET_SESSION_MISMATCH',
          message: 'Review notice target session does not match report recipient',
        };
      }
      const refs = parseReferences(row.references_json) ?? {};
      const nextReviewNotices: Record<string, OrcaReviewNoticePairReceipts> = {
        ...(refs.reviewNotices ?? {}),
      };
      const prevPair = nextReviewNotices[correctionId] ?? {};
      const prev = prevPair[args.recipient];
      if (prev?.state === 'accepted') {
        return { ok: true, updated: false, message: toMessageRecord(row) };
      }
      const isResolvingInFlight =
        args.allowResolveInFlight === true
        && prev?.state === 'unknown'
        && prev.errorCode === 'DISPATCH_IN_FLIGHT';
      if (
        prev?.state === 'unknown'
        && !isResolvingInFlight
        && (args.state === 'rejected' || args.state === 'skipped_inactive')
      ) {
        return { ok: true, updated: false, message: toMessageRecord(row) };
      }
      const errorCode =
        typeof args.errorCode === 'string' && args.errorCode.trim().length > 0
          ? args.errorCode.trim()
          : undefined;
      const nextEntry: OrcaReviewNoticeStoredReceipt = {
        clientId,
        targetSessionId,
        state: args.state,
        ...(errorCode ? { errorCode } : {}),
        updatedAt: args.now,
      };
      nextReviewNotices[correctionId] = {
        ...prevPair,
        [args.recipient]: nextEntry,
      };
      const encoded = encodeReferences({
        ...refs,
        reviewNotices: nextReviewNotices,
      });
      const receiptChangeSeq = allocateTeamChangeSeq(args.teamId);
      db.prepare(
        `UPDATE orca_team_messages SET references_json = ?, change_seq = ?, updated_at = ? WHERE id = ?`,
      ).run(encoded, receiptChangeSeq, args.now, args.reportMessageId);
      const updated = selectMessageById.get(args.reportMessageId) as Record<string, unknown>;
      return { ok: true, updated: true, message: toMessageRecord(updated) };
    });
  }

  if (args.action === 'markPeerUserMessageConfirmed') {
    return runImmediate(() => {
      if (args.clientId.startsWith('orca-peer-review:')) {
        const parts = args.clientId.split(':');
        if (parts.length !== 4) {
          return { ok: false, errorCode: 'INVALID_ARGUMENT', message: 'Malformed review notice clientId' };
        }
        const reportMessageId = parts[1]?.trim() ?? '';
        const recipient = parts[3];
        if (!reportMessageId || (recipient !== 'lead' && recipient !== 'reporter')) {
          return { ok: false, errorCode: 'INVALID_ARGUMENT', message: 'Malformed review notice clientId' };
        }
        const reportRow = selectMessageById.get(reportMessageId) as Record<string, unknown> | undefined;
        if (!reportRow || reportRow.channel_kind !== 'lead_report') {
          return { ok: false, errorCode: 'NOT_FOUND', message: 'Lead report record not found' };
        }
        const expectedTargetSessionId =
          recipient === 'lead'
            ? String(reportRow.recipient_session_id)
            : String(reportRow.sender_session_id);
        if (args.sessionId !== expectedTargetSessionId) {
          return {
            ok: false,
            errorCode: 'TARGET_SESSION_MISMATCH',
            message: 'Review notice target session does not match report recipient',
          };
        }
      }
      const actualClientId =
        typeof args.actualClientId === 'string' && args.actualClientId.trim().length > 0
          ? args.actualClientId.trim()
          : args.clientId;
      let totalChanges = 0;
      if (actualClientId !== args.clientId) {
        const changedActual = db
          .prepare(
            `UPDATE messages
             SET agent_meta = json_set(
               CASE
                 WHEN agent_meta IS NOT NULL AND json_valid(agent_meta) AND json_type(agent_meta) = 'object'
                   THEN agent_meta
                 ELSE '{}'
               END,
               '$.peerHandoffConfirmed',
               json('true'),
               '$.peerCanonicalClientId',
               ?
             )
             WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL`,
          )
          .run(args.clientId, args.sessionId, actualClientId);
        totalChanges += changedActual.changes;
        const changedCanonical = db
          .prepare(
            `UPDATE messages
             SET agent_meta = json_set(
               CASE
                 WHEN agent_meta IS NOT NULL AND json_valid(agent_meta) AND json_type(agent_meta) = 'object'
                   THEN agent_meta
                 ELSE '{}'
               END,
               '$.peerHandoffConfirmed',
               json('true')
             )
             WHERE session_id = ? AND client_id = ? AND role = 'user'`,
          )
          .run(args.sessionId, args.clientId);
        totalChanges += changedCanonical.changes;
      } else {
        const changed = db
          .prepare(
            `UPDATE messages
             SET agent_meta = json_set(
               CASE
                 WHEN agent_meta IS NOT NULL AND json_valid(agent_meta) AND json_type(agent_meta) = 'object'
                   THEN agent_meta
                 ELSE '{}'
               END,
               '$.peerHandoffConfirmed',
               json('true')
             )
             WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL`,
          )
          .run(args.sessionId, args.clientId);
        totalChanges += changed.changes;
      }
      return { ok: true, updated: totalChanges > 0 };
    });
  }

  if (args.action === 'hasConfirmedUserHandoff') {
    return {
      ok: true,
      updated: hasConfirmedPeerHandoffReceipt(args.sessionId, args.clientId),
    };
  }

  if (args.action === 'reconcileConfirmedPendingPeerMessages') {
    return runImmediate(() => {
      const excluded = new Set(normalizeIdList(args.excludeClientIds));
      const rows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer' AND delivery_status IN ('pending', 'queued', 'uncertain')
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(args.teamId) as Record<string, unknown>[];
      const promoted: OrcaTeamMessageRecord[] = [];
      for (const row of rows) {
        const msgId = String(row.id);
        if (excluded.has(msgId)) continue;
        const recipientSessionId = String(row.recipient_session_id);
        if (!hasConfirmedPeerHandoffReceipt(recipientSessionId, msgId)) continue;
        const promoteSeq = allocateTeamChangeSeq(args.teamId);
        const changed = db
          .prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'accepted', error_code = NULL, error_message = NULL, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status IN ('pending', 'queued', 'uncertain')`,
          )
          .run(promoteSeq, args.now, msgId);
        if (changed.changes > 0) {
          const updatedRow = selectMessageById.get(msgId) as Record<string, unknown> | undefined;
          if (updatedRow) promoted.push(toMessageRecord(updatedRow));
        }
      }
      return { ok: true, messages: promoted };
    });
  }

  if (args.action === 'reconcileTombstonedPeerMessages') {
    return runImmediate(() => {
      const excluded = new Set(normalizeIdList(args.excludeClientIds));
      const confirmedQueued = new Set(normalizeIdList(args.confirmedQueuedMessageIds));
      const restoredQueueSessions =
        args.restoredQueueSessionIds !== undefined
          ? new Set(normalizeIdList(args.restoredQueueSessionIds))
          : undefined;
      const excludedRecipients = new Set(normalizeIdList(args.excludeRecipientSessionIds));
      const plainQueuedCache = new Map<string, Set<string>>();
      let rows: Record<string, unknown>[];
      if (args.messageIds !== undefined) {
        const targetIds = normalizeIdList(args.messageIds);
        if (targetIds.length === 0) {
          return { ok: true, messages: [] };
        }
        const placeholders = targetIds.map(() => '?').join(', ');
        rows = db
          .prepare(
            `SELECT * FROM orca_team_messages
             WHERE team_id = ? AND channel_kind = 'peer' AND delivery_status IN ('pending', 'queued')
               AND id IN (${placeholders})
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(args.teamId, ...targetIds) as Record<string, unknown>[];
      } else {
        rows = db
          .prepare(
            `SELECT * FROM orca_team_messages
             WHERE team_id = ? AND channel_kind = 'peer' AND delivery_status IN ('pending', 'queued')
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(args.teamId) as Record<string, unknown>[];
      }
      const reconciled: OrcaTeamMessageRecord[] = [];
      for (const row of rows) {
        const msgId = String(row.id);
        if (excludedRecipients.has(String(row.recipient_session_id))) continue;
        const cls = classifyDisconnectRow(row, {
          excluded,
          confirmedQueued,
          restoredQueueSessions,
          plainQueuedCache,
          strictEvidence: false,
        });
        if (cls !== 'confirmed_removed') continue;
        const changeSeq = allocateTeamChangeSeq(args.teamId);
        const changed = db
          .prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'rejected', error_code = 'DELIVERY_REMOVED',
                 error_message = 'Peer message was removed before delivery confirmation',
                 change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
          )
          .run(changeSeq, args.now, msgId);
        if (changed.changes > 0) {
          const updatedRow = selectMessageById.get(msgId) as Record<string, unknown> | undefined;
          if (updatedRow) reconciled.push(toMessageRecord(updatedRow));
        }
      }
      return { ok: true, messages: reconciled };
    });
  }

  if (args.action === 'reconcilePendingPeerMessage') {
    return runImmediate(() => {
      const row = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
      if (!row) {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'Peer message not found' };
      }
      const effective = resolveMergedTarget(row);
      if (effective.channel_kind !== 'peer') {
        return {
          ok: false,
          errorCode: 'INVALID_CHANNEL',
          message: 'Not a peer message',
          record: toMessageRecord(effective),
        };
      }
      const effectiveId = String(effective.id);
      const initialStatus = String(effective.delivery_status);
      if (initialStatus !== 'pending' && initialStatus !== 'queued') {
        return {
          ok: true,
          pendingResolution: 'already_settled',
          message: toMessageRecord(effective),
        };
      }
      const recipientSessionId = String(effective.recipient_session_id);
      if (hasConfirmedPeerHandoffReceipt(recipientSessionId, effectiveId)) {
        const promoted = promoteConfirmedHandoffRow(effective, args.now);
        return {
          ok: true,
          pendingResolution: 'accepted',
          message: toMessageRecord(promoted),
        };
      }
      const snapshotEntry =
        args.coordinatorChecked === true
          ? { state: 'absent' as const }
          : inspectSnapshotPendingEntryState(recipientSessionId, effectiveId);
      const effectiveTeamId = String(effective.team_id);
      if (args.coordinatorUncertain === true || snapshotEntry.state === 'uncertain') {
        const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'uncertain', error_code = 'DELIVERY_UNKNOWN',
               error_message = 'Peer message delivery outcome unconfirmed on retry', change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
        ).run(changeSeq, args.now, effectiveId);
        const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
        return {
          ok: true,
          pendingResolution: 'uncertain',
          message: toMessageRecord(updated),
        };
      }
      let hasTombstoneRow = false;
      let hasNonTombstoneRemovedRow = false;
      let hasActiveUserRow = false;
      try {
        const msgRows = db
          .prepare(
            `SELECT role, rewind_at,
                coalesce(created_at <= (SELECT cleared_at FROM sessions WHERE id = ?), 0) AS cleared
              FROM messages
              WHERE session_id = ? AND client_id = ?`,
          )
          .all(recipientSessionId, recipientSessionId, effectiveId) as Array<{
          role?: unknown;
          rewind_at?: unknown;
          cleared?: unknown;
        }>;
        for (const msgRow of msgRows) {
          if (msgRow.role === 'message_tombstone') {
            hasTombstoneRow = true;
          } else if (msgRow.role !== 'user' || msgRow.rewind_at !== null || Number(msgRow.cleared) === 1) {
            hasNonTombstoneRemovedRow = true;
          } else {
            hasActiveUserRow = true;
          }
        }
      } catch {
        return {
          ok: false,
          errorCode: 'STORAGE_UNAVAILABLE',
          message: 'Peer delivery receipt query failed while reconciling pending message',
        };
      }
      const memberCheck = checkActiveTeamAndMembers(
        effectiveTeamId,
        String(effective.sender_session_id),
        recipientSessionId,
      );
      const pair = orderPair(String(effective.sender_session_id), recipientSessionId);
      const linkRow = pair
        ? (selectLinkByPair.get(effectiveTeamId, pair[0], pair[1]) as Record<string, unknown> | undefined)
        : undefined;
      const activeEpoch = linkRow && linkRow.status === 'active' ? Number(linkRow.link_epoch) : null;
      const rowEpoch = effective.link_epoch === null ? null : Number(effective.link_epoch);
      const linkMatches = activeEpoch !== null && rowEpoch === activeEpoch;
      const mergedSurvivorId =
        args.coordinatorMergedIntoId
        ?? (args.coordinatorChecked === true ? undefined : snapshotEntry.mergedIntoMessageId);
      if (
        mergedSurvivorId
        && mergedSurvivorId !== effectiveId
        && args.coordinatorRemoved !== true
        && !hasActiveUserRow
        && !hasNonTombstoneRemovedRow
      ) {
        const survivorRow = selectMessageById.get(mergedSurvivorId) as Record<string, unknown> | undefined;
        const survivorLiveInPair =
          Boolean(survivorRow)
          && survivorRow!.team_id === effective.team_id
          && survivorRow!.channel_kind === 'peer'
          && survivorRow!.sender_session_id === effective.sender_session_id
          && survivorRow!.recipient_session_id === recipientSessionId
          && (survivorRow!.delivery_status === 'pending' || survivorRow!.delivery_status === 'queued')
          && !hasRemovedReceiptRow(recipientSessionId, mergedSurvivorId);
        if (survivorLiveInPair) {
          const survivorEpoch = survivorRow!.link_epoch === null ? null : Number(survivorRow!.link_epoch);
          if (!memberCheck.ok || !linkMatches || survivorEpoch !== activeEpoch) {
            const voidCode = !memberCheck.ok ? memberCheck.errorCode : 'LINK_EPOCH_MISMATCH';
            const voidMsg = !memberCheck.ok ? memberCheck.message : 'Peer link inactive or epoch changed before retry';
            const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
            db.prepare(
              `UPDATE orca_team_messages
               SET delivery_status = 'voided_disconnected', error_code = ?,
                   error_message = ?, change_seq = ?, updated_at = ?
               WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
            ).run(voidCode, voidMsg, changeSeq, args.now, effectiveId);
            const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
            return {
              ok: true,
              pendingResolution: 'voided',
              message: toMessageRecord(updated),
            };
          }
          if (initialStatus === 'pending') {
            const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
            db.prepare(
              `UPDATE orca_team_messages
               SET delivery_status = 'queued', error_code = NULL, error_message = NULL, change_seq = ?, updated_at = ?
               WHERE id = ? AND delivery_status = 'pending'`,
            ).run(changeSeq, args.now, effectiveId);
          }
          const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
          return {
            ok: true,
            pendingResolution: 'queued',
            message: toMessageRecord(updated),
          };
        }
      }
      const hasRemovedRow =
        args.coordinatorRemoved === true || hasNonTombstoneRemovedRow || hasTombstoneRow;
      if (hasRemovedRow) {
        const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'rejected', error_code = 'DELIVERY_REMOVED',
               error_message = 'Peer message was removed before delivery confirmation',
               void_notified_at = COALESCE(void_notified_at, ?), change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
        ).run(args.now, changeSeq, args.now, effectiveId);
        const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
        return {
          ok: true,
          pendingResolution: 'removed',
          message: toMessageRecord(updated),
        };
      }
      const inQueue =
        args.coordinatorInQueue === true
        || (args.coordinatorChecked !== true && snapshotEntry.state === 'plain_queued');
      const liveInRecipient = args.coordinatorRetryable === true || (inQueue && !hasActiveUserRow);
      if (liveInRecipient) {
        if (!memberCheck.ok || !linkMatches) {
          const voidCode = !memberCheck.ok ? memberCheck.errorCode : 'LINK_EPOCH_MISMATCH';
          const voidMsg = !memberCheck.ok ? memberCheck.message : 'Peer link inactive or epoch changed before retry';
          const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
          db.prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'voided_disconnected', error_code = ?,
                 error_message = ?, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
          ).run(voidCode, voidMsg, changeSeq, args.now, effectiveId);
          const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
          return {
            ok: true,
            pendingResolution: 'voided',
            message: toMessageRecord(updated),
          };
        }
        if (initialStatus === 'pending') {
          const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
          db.prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'queued', error_code = NULL, error_message = NULL, change_seq = ?, updated_at = ?
             WHERE id = ? AND delivery_status = 'pending'`,
          ).run(changeSeq, args.now, effectiveId);
        }
        const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
        return {
          ok: true,
          pendingResolution: 'queued',
          message: toMessageRecord(updated),
        };
      }
      if (hasActiveUserRow) {
        const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'uncertain', error_code = 'DELIVERY_UNKNOWN',
               error_message = 'Peer message delivery outcome unconfirmed on retry', change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status IN ('pending', 'queued')`,
        ).run(changeSeq, args.now, effectiveId);
        const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
        return {
          ok: true,
          pendingResolution: 'uncertain',
          message: toMessageRecord(updated),
        };
      }
      if (initialStatus === 'queued') {
        return {
          ok: true,
          pendingResolution: 'already_settled',
          message: toMessageRecord(effective),
        };
      }
      if (!memberCheck.ok || !linkMatches) {
        const voidCode = !memberCheck.ok ? memberCheck.errorCode : 'LINK_EPOCH_MISMATCH';
        const voidMsg = !memberCheck.ok ? memberCheck.message : 'Peer link inactive or epoch changed before retry';
        const changeSeq = allocateTeamChangeSeq(effectiveTeamId);
        db.prepare(
          `UPDATE orca_team_messages
           SET delivery_status = 'voided_disconnected', error_code = ?,
               error_message = ?, change_seq = ?, updated_at = ?
           WHERE id = ? AND delivery_status = 'pending'`,
        ).run(voidCode, voidMsg, changeSeq, args.now, effectiveId);
        const updated = selectMessageById.get(effectiveId) as Record<string, unknown>;
        return {
          ok: true,
          pendingResolution: 'voided',
          message: toMessageRecord(updated),
        };
      }
      return {
        ok: true,
        pendingResolution: 'resume_dispatch',
        message: toMessageRecord(effective),
      };
    });
  }

  if (args.action === 'getMessageById') {
    const row = selectMessageById.get(args.messageId) as Record<string, unknown> | undefined;
    if (!row || row.team_id !== args.teamId) {
      return { ok: true, message: null };
    }
    if (
      args.callerRole !== 'lead'
      && row.sender_session_id !== args.callerSessionId
      && row.recipient_session_id !== args.callerSessionId
    ) {
      return { ok: false, errorCode: 'NOT_AUTHORIZED', message: 'Caller is not a participant in this message' };
    }
    return { ok: true, message: toMessageRecord(row) };
  }

  if (args.action === 'getLeadReportByReportId') {
    const row = args.reporterSessionId
      ? (db
          .prepare(
            `SELECT * FROM orca_team_messages
             WHERE team_id = ? AND channel_kind = 'lead_report' AND sender_session_id = ? AND request_id = ?
             LIMIT 1`,
          )
          .get(args.teamId, args.reporterSessionId, args.reportId) as Record<string, unknown> | undefined)
      : (db
          .prepare(
            `SELECT * FROM orca_team_messages WHERE team_id = ? AND channel_kind = 'lead_report' AND request_id = ? LIMIT 1`,
          )
          .get(args.teamId, args.reportId) as Record<string, unknown> | undefined);
    if (!row) {
      return { ok: true, message: null, adoptedMessages: [], correctionsByAdoptedId: {} };
    }
    const report = toMessageRecord(row);
    const adoptedMessages: OrcaTeamMessageRecord[] = [];
    const adoptedSet = new Set<string>(report.adoptedMessageIds);
    for (const adoptedId of report.adoptedMessageIds) {
      const aRow = selectMessageById.get(adoptedId) as Record<string, unknown> | undefined;
      if (aRow && aRow.team_id === args.teamId) {
        adoptedMessages.push(toMessageRecord(aRow));
      }
    }
    const correctionsByAdoptedId: Record<string, OrcaTeamMessageRecord[]> = {};
    if (adoptedSet.size > 0) {
      const teamRefRows = db
        .prepare(
          `SELECT * FROM orca_team_messages WHERE team_id = ? AND references_json IS NOT NULL ORDER BY created_at ASC, rowid ASC`,
        )
        .all(args.teamId) as Record<string, unknown>[];
      for (const candidateRow of teamRefRows) {
        const rec = toMessageRecord(candidateRow);
        if (rec.correctsMessageId && adoptedSet.has(rec.correctsMessageId)) {
          const list = correctionsByAdoptedId[rec.correctsMessageId] ?? [];
          list.push(rec);
          correctionsByAdoptedId[rec.correctsMessageId] = list;
        }
      }
    }
    return {
      ok: true,
      message: report,
      adoptedMessages,
      correctionsByAdoptedId,
    };
  }

  if (args.action === 'getMessagesByIds') {
    const ids = normalizeIdList(args.messageIds);
    if (ids.length === 0) {
      return { ok: true, messages: [] };
    }
    const bodyColumn = args.includeBody === true ? 'body' : "'' AS body";
    const rows = db
      .prepare(
        `WITH requested(id) AS (SELECT value FROM json_each(?)),
         direct_rows AS (
           SELECT id, merged_into_message_id, references_json
           FROM orca_team_messages
           WHERE team_id = ? AND id IN (SELECT id FROM requested)
         ),
         needed(id) AS (
           SELECT id FROM direct_rows
           UNION
           SELECT merged_into_message_id FROM direct_rows WHERE merged_into_message_id IS NOT NULL
           UNION
           SELECT je.value
           FROM direct_rows d
           JOIN json_each(d.references_json, '$.replyToMessageIds') je
           WHERE d.references_json IS NOT NULL
         ),
         resolved_needed(id) AS (
           SELECT id FROM needed
           UNION
           SELECT m.merged_into_message_id
           FROM orca_team_messages m
           WHERE m.team_id = ? AND m.id IN (SELECT id FROM needed) AND m.merged_into_message_id IS NOT NULL
         )
         SELECT
           id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind,
           link_epoch, message_kind, expects_reply, references_json, assignment_id,
           ${bodyColumn}, delivery_mode, delivery_status, merged_into_message_id,
           error_code, error_message, void_notified_at, revision, change_seq, created_at, updated_at
         FROM orca_team_messages
         WHERE team_id = ? AND id IN (SELECT id FROM resolved_needed)
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(JSON.stringify(ids), args.teamId, args.teamId, args.teamId) as Record<string, unknown>[];
    return {
      ok: true,
      messages: rows.map(toMessageRecord),
    };
  }

  if (args.action === 'listTeamPeerGraph') {
    const mode = args.mode ?? 'full';
    const linkRows = db
      .prepare(
        `SELECT * FROM orca_team_links WHERE team_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(args.teamId) as Record<string, unknown>[];

    if (mode === 'review') {
      const messageRows = db
        .prepare(
          `SELECT
             id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind,
             link_epoch, message_kind, expects_reply, references_json, assignment_id,
             CASE
               WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN ''
               WHEN channel_kind = 'lead_report' OR message_kind = 'correction' THEN substr(body, 1, 512)
               ELSE ''
             END AS body,
             delivery_mode, delivery_status, merged_into_message_id,
             error_code, error_message, void_notified_at, revision, change_seq, created_at, updated_at
           FROM orca_team_messages
           WHERE team_id = ?
             AND (
               channel_kind = 'lead_report'
               OR (channel_kind = 'peer' AND message_kind = 'correction' AND references_json IS NOT NULL)
               OR merged_into_message_id IS NOT NULL
             )
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(args.teamId) as Record<string, unknown>[];
      return {
        ok: true,
        links: linkRows.map(toLinkRecord),
        messages: messageRows.map(toMessageRecord),
      };
    }

    if (mode === 'wait') {
      const closurePrefixes = [
        'orca-peer-void:',
        'orca-peer-noreply:',
        'orca-peer-archived:',
        'orca-peer-hotoff:',
        'orca-peer-removed:',
      ];
      const noticeRows = db
        .prepare(
          `SELECT DISTINCT
             m.session_id,
             m.client_id AS actual_client_id,
             CASE
               WHEN m.client_id LIKE 'orca-peer-void:%'
                 OR m.client_id LIKE 'orca-peer-noreply:%'
                 OR m.client_id LIKE 'orca-peer-archived:%'
                 OR m.client_id LIKE 'orca-peer-hotoff:%'
                 OR m.client_id LIKE 'orca-peer-removed:%'
                 THEN m.client_id
               ELSE json_extract(m.agent_meta, '$.peerCanonicalClientId')
             END AS client_id,
             CASE
               WHEN json_valid(m.agent_meta) AND (
                 (
                   (
                     m.client_id LIKE 'orca-peer-void:%'
                     OR m.client_id LIKE 'orca-peer-noreply:%'
                     OR m.client_id LIKE 'orca-peer-archived:%'
                     OR m.client_id LIKE 'orca-peer-hotoff:%'
                     OR m.client_id LIKE 'orca-peer-removed:%'
                   )
                   AND (
                     json_extract(m.agent_meta, '$.peerHandoffConfirmed') = 1
                     OR (json_extract(m.agent_meta, '$.delivery') = 'steer' AND m.rewind_at IS NULL)
                   )
                 )
                 OR (
                   (
                     json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-void:%'
                     OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-noreply:%'
                     OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-archived:%'
                     OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-hotoff:%'
                     OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-removed:%'
                   )
                   AND json_extract(m.agent_meta, '$.peerHandoffConfirmed') = 1
                 )
               )
               THEN 1
               ELSE 0
             END AS is_confirmed
           FROM messages m
           WHERE m.session_id IN (
             SELECT session_id FROM orca_workers WHERE team_id = ?
             UNION
             SELECT DISTINCT sender_session_id FROM orca_team_messages WHERE team_id = ? AND channel_kind = 'peer'
           )
             AND m.role = 'user'
             AND (
               (
                 json_valid(m.agent_meta)
                 AND (
                   (
                     (
                       m.client_id LIKE 'orca-peer-void:%'
                       OR m.client_id LIKE 'orca-peer-noreply:%'
                       OR m.client_id LIKE 'orca-peer-archived:%'
                       OR m.client_id LIKE 'orca-peer-hotoff:%'
                       OR m.client_id LIKE 'orca-peer-removed:%'
                     )
                     AND (
                       json_extract(m.agent_meta, '$.peerHandoffConfirmed') = 1
                       OR (json_extract(m.agent_meta, '$.delivery') = 'steer' AND m.rewind_at IS NULL)
                     )
                   )
                   OR (
                     (
                       json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-void:%'
                       OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-noreply:%'
                       OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-archived:%'
                       OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-hotoff:%'
                       OR json_extract(m.agent_meta, '$.peerCanonicalClientId') LIKE 'orca-peer-removed:%'
                     )
                     AND json_extract(m.agent_meta, '$.peerHandoffConfirmed') = 1
                   )
                 )
               )
               OR (
                 m.rewind_at IS NULL
                 AND COALESCE(m.created_at <= (SELECT cleared_at FROM sessions WHERE id = m.session_id), 0) = 0
                 AND (
                   m.client_id LIKE 'orca-peer-void:%'
                   OR m.client_id LIKE 'orca-peer-noreply:%'
                   OR m.client_id LIKE 'orca-peer-archived:%'
                   OR m.client_id LIKE 'orca-peer-hotoff:%'
                   OR m.client_id LIKE 'orca-peer-removed:%'
                 )
               )
             )`,
        )
        .all(args.teamId, args.teamId) as Array<{
          session_id: string;
          actual_client_id: string;
          client_id: string;
          is_confirmed: number;
        }>;

      const excludedNotices = new Set(normalizeIdList(args.excludeNoticeClientIds));
      const closedEntries: Array<{ s: string; q: string }> = [];
      const seenClosedEntry = new Set<string>();
      const uncertainEntries: Array<{ s: string; q: string }> = [];
      const seenUncertainEntry = new Set<string>();
      for (const row of noticeRows) {
        const sid = String(row.session_id);
        const actualCid = String(row.actual_client_id);
        const cid = String(row.client_id);
        if (excludedNotices.has(cid) || excludedNotices.has(actualCid)) continue;
        const confirmed = Number(row.is_confirmed) === 1;
        const targetEntries = confirmed ? closedEntries : uncertainEntries;
        const seenSet = confirmed ? seenClosedEntry : seenUncertainEntry;
        for (const prefix of closurePrefixes) {
          if (!cid.startsWith(prefix)) continue;
          const rest = cid.slice(prefix.length).split(':')[0] ?? '';
          for (const rawQ of rest.split(',')) {
            const qId = rawQ.trim();
            if (!qId) continue;
            const key = `${sid}\u0000${qId}`;
            if (seenSet.has(key)) continue;
            seenSet.add(key);
            targetEntries.push({ s: sid, q: qId });
          }
          break;
        }
      }

      const resolveNoticeQuestionIds = (entries: Array<{ s: string; q: string }>): string[] => {
        if (entries.length === 0) return [];
        const rows = db
          .prepare(
            `WITH alias_map(src_id, canon_id) AS (
               SELECT id, COALESCE(merged_into_message_id, id)
               FROM orca_team_messages
               WHERE team_id = ? AND channel_kind = 'peer'
             )
             SELECT DISTINCT q.id AS q_id
             FROM json_each(?) ce
             LEFT JOIN alias_map am ON am.src_id = json_extract(ce.value, '$.q')
             JOIN orca_team_messages q ON q.id = COALESCE(am.canon_id, json_extract(ce.value, '$.q'))
             WHERE q.team_id = ?
               AND q.channel_kind = 'peer'
               AND q.sender_session_id = json_extract(ce.value, '$.s')`,
          )
          .all(args.teamId, JSON.stringify(entries), args.teamId) as Array<{ q_id: string }>;
        return rows.map((row) => String(row.q_id));
      };
      const closedByNoticeQuestionIds = resolveNoticeQuestionIds(closedEntries);
      const closedByNoticeSet = new Set(closedByNoticeQuestionIds);
      const uncertainByNoticeQuestionIds = resolveNoticeQuestionIds(uncertainEntries).filter(
        (qId) => !closedByNoticeSet.has(qId),
      );
      const closedByNoticeJson = JSON.stringify(closedByNoticeQuestionIds);
      const includeIds = normalizeIdList(args.includeMessageIds);
      const includeIdsJson = JSON.stringify(includeIds);

      const messageRows = db
        .prepare(
          `WITH alias_map(src_id, canon_id) AS (
             SELECT id, COALESCE(merged_into_message_id, id)
             FROM orca_team_messages
             WHERE team_id = ? AND channel_kind = 'peer'
           ),
           closed_notice_q(q_id) AS (
             SELECT value FROM json_each(?)
           ),
           answered_q(q_id) AS (
             SELECT DISTINCT COALESCE(am.canon_id, je.value)
             FROM orca_team_messages r
             JOIN json_each(r.references_json, '$.replyToMessageIds') je
             LEFT JOIN alias_map am ON am.src_id = je.value
             JOIN orca_team_messages q ON q.id = COALESCE(am.canon_id, je.value)
             WHERE r.team_id = ?
               AND r.channel_kind = 'peer'
               AND r.references_json IS NOT NULL
               AND r.delivery_status IN ('accepted', 'delivered')
               AND q.team_id = ?
               AND q.channel_kind = 'peer'
               AND q.expects_reply = 1
               AND r.sender_session_id = q.recipient_session_id
               AND r.recipient_session_id = q.sender_session_id
           ),
           open_q(q_id) AS (
             SELECT q.id
             FROM orca_team_messages q
             WHERE q.team_id = ?
               AND q.channel_kind = 'peer'
               AND q.expects_reply = 1
               AND (
                 q.delivery_status IN ('pending', 'queued', 'accepted', 'delivered', 'uncertain')
                 OR (
                   q.delivery_status = 'voided_disconnected'
                   AND q.void_notified_at IS NULL
                 )
                 OR (
                   q.delivery_status = 'rejected'
                   AND q.error_code = 'DELIVERY_REMOVED'
                   AND q.void_notified_at IS NULL
                 )
               )
               AND q.id NOT IN (SELECT q_id FROM answered_q)
               AND q.id NOT IN (SELECT q_id FROM closed_notice_q)
           ),
           inc_raw(id) AS (
             SELECT value FROM json_each(?)
           ),
           inc_expanded(id) AS (
             SELECT id FROM inc_raw
             UNION
             SELECT am.canon_id FROM alias_map am WHERE am.src_id IN (SELECT id FROM inc_raw)
             UNION
             SELECT COALESCE(am.canon_id, je.value)
             FROM orca_team_messages m
             JOIN json_each(m.references_json, '$.replyToMessageIds') je
             LEFT JOIN alias_map am ON am.src_id = je.value
             WHERE m.team_id = ?
               AND m.channel_kind = 'peer'
               AND m.references_json IS NOT NULL
               AND m.id IN (SELECT id FROM inc_raw)
           )
           SELECT
             m.id, m.team_id, m.sender_session_id, m.recipient_session_id, m.request_id, m.channel_kind,
             m.link_epoch, m.message_kind, m.expects_reply, m.references_json, m.assignment_id,
             '' AS body, m.delivery_mode, m.delivery_status, m.merged_into_message_id,
             m.error_code, m.error_message, m.void_notified_at, m.revision, m.change_seq, m.created_at, m.updated_at
           FROM orca_team_messages m
           WHERE m.team_id = ?
             AND m.channel_kind = 'peer'
             AND (
               m.id IN (SELECT q_id FROM open_q)
               OR m.id IN (SELECT id FROM inc_expanded)
               OR (
                 m.delivery_status IN ('pending', 'queued', 'uncertain')
                 AND m.references_json IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                   FROM json_each(m.references_json, '$.replyToMessageIds') je
                   LEFT JOIN alias_map am ON am.src_id = je.value
                   WHERE COALESCE(am.canon_id, je.value) IN (SELECT q_id FROM open_q)
                 )
               )
               OR (
                 m.references_json IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                   FROM json_each(m.references_json, '$.replyToMessageIds') je
                   LEFT JOIN alias_map am ON am.src_id = je.value
                   WHERE COALESCE(am.canon_id, je.value) IN (SELECT id FROM inc_expanded)
                 )
               )
               OR (
                 m.merged_into_message_id IS NOT NULL
                 AND (
                   m.merged_into_message_id IN (SELECT q_id FROM open_q)
                   OR m.merged_into_message_id IN (SELECT id FROM inc_expanded)
                 )
               )
             )
           ORDER BY m.created_at ASC, m.rowid ASC`,
        )
        .all(
          args.teamId,
          closedByNoticeJson,
          args.teamId,
          args.teamId,
          args.teamId,
          includeIdsJson,
          args.teamId,
          args.teamId,
        ) as Record<string, unknown>[];
      return {
        ok: true,
        links: linkRows.map(toLinkRecord),
        messages: messageRows.map(toMessageRecord),
        closedByNoticeQuestionIds,
        uncertainByNoticeQuestionIds,
      };
    }

    const messageRows = db
      .prepare(
        `SELECT * FROM orca_team_messages WHERE team_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(args.teamId) as Record<string, unknown>[];
    return {
      ok: true,
      links: linkRows.map(toLinkRecord),
      messages: messageRows.map(toMessageRecord),
    };
  }

  if (args.action === 'listActivePeerCollabTeams') {
    const rows = db
      .prepare(
        `SELECT DISTINCT t.id AS team_id
         FROM orca_teams t
         WHERE t.status = 'active'
           AND (
             EXISTS (SELECT 1 FROM orca_team_links l WHERE l.team_id = t.id)
             OR EXISTS (SELECT 1 FROM orca_team_messages m WHERE m.team_id = t.id)
           )
         ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all() as Array<{ team_id: string }>;
    return {
      ok: true,
      teamIds: rows.map((row) => String(row.team_id)),
    };
  }

  if (args.action === 'listTeamsPendingDisableEpoch') {
    const epoch = Number.isInteger(args.deviceDisableEpoch) && args.deviceDisableEpoch >= 0
      ? args.deviceDisableEpoch
      : 0;
    const includeAll = args.includeAllActive === true;
    const rows = args.teamId
      ? (db
          .prepare(
            `SELECT t.id AS team_id
             FROM orca_teams t
             WHERE t.id = ? AND t.status = 'active'
               AND (
                 t.peer_collab_disable_epoch < ?
                 OR (
                   ? = 1
                   AND EXISTS (
                     SELECT 1 FROM orca_team_messages m
                     WHERE m.team_id = t.id
                       AND m.channel_kind = 'peer'
                       AND m.delivery_status IN ('pending', 'queued')
                   )
                 )
               )`,
          )
          .all(args.teamId, epoch, includeAll ? 1 : 0) as Array<{ team_id: string }>)
      : (db
          .prepare(
            `SELECT t.id AS team_id
             FROM orca_teams t
             WHERE t.status = 'active'
               AND (
                 t.peer_collab_disable_epoch < ?
                 OR (
                   ? = 1
                   AND EXISTS (
                     SELECT 1 FROM orca_team_messages m
                     WHERE m.team_id = t.id
                       AND m.channel_kind = 'peer'
                       AND m.delivery_status IN ('pending', 'queued')
                   )
                 )
               )
             ORDER BY t.created_at ASC, t.rowid ASC`,
          )
          .all(epoch, includeAll ? 1 : 0) as Array<{ team_id: string }>);
    return {
      ok: true,
      teamIds: rows.map((row) => String(row.team_id)),
    };
  }

  if (args.action === 'advanceTeamDisableEpoch') {
    const epoch = Number.isInteger(args.disableEpoch) && args.disableEpoch >= 0
      ? args.disableEpoch
      : 0;
    return runImmediate(() => {
      db.prepare(
        `UPDATE orca_teams
         SET peer_collab_disable_epoch = MAX(peer_collab_disable_epoch, ?)
         WHERE id = ?`,
      ).run(epoch, args.teamId);
      return { ok: true, updated: true };
    });
  }

  if (args.action === 'voidPendingForTeam') {
    return runImmediate(() => {
      const excluded = new Set(normalizeIdList(args.excludeMessageIds));
      const confirmedQueued = new Set(normalizeIdList(args.confirmedQueuedMessageIds));
      const plainQueuedCache = new Map<string, Set<string>>();
      const pendingRows = db
        .prepare(
          `SELECT * FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer'
             AND delivery_status IN ('pending', 'queued')`,
        )
        .all(args.teamId) as Record<string, unknown>[];
      const voidedMessages: OrcaTeamMessageRecord[] = [];
      for (const row of pendingRows) {
        const voided = settleDisconnectOrArchiveRow(row, {
          excluded,
          confirmedQueued,
          plainQueuedCache,
          reasonCode: args.reasonCode,
          reasonMessage: args.reasonMessage,
          bumpRevision: true,
          now: args.now,
        });
        if (voided) voidedMessages.push(voided);
      }
      if (
        typeof args.advanceDisableEpoch === 'number'
        && Number.isInteger(args.advanceDisableEpoch)
        && args.advanceDisableEpoch > 0
      ) {
        db.prepare(
          `UPDATE orca_teams
           SET peer_collab_disable_epoch = MAX(peer_collab_disable_epoch, ?)
           WHERE id = ?`,
        ).run(args.advanceDisableEpoch, args.teamId);
      }
      return { ok: true, voidedMessages };
    });
  }

  if (args.action === 'recordLeadAssignmentSettlement') {
    return runImmediate(() => {
      const assignmentId = typeof args.assignmentId === 'string' ? args.assignmentId.trim() : '';
      if (!assignmentId) {
        return { ok: false, errorCode: 'INVALID_ARGS', message: 'assignmentId is required' };
      }
      const parseAgentMetaObject = (raw: string | null): Record<string, unknown> => {
        if (!raw) return {};
        try {
          const parsed = JSON.parse(raw) as unknown;
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? { ...(parsed as Record<string, unknown>) }
            : {};
        } catch {
          return {};
        }
      };
      const peerRows = db
        .prepare(
          `SELECT id, references_json
           FROM orca_team_messages
           WHERE team_id = ?
             AND sender_session_id = ?
             AND channel_kind = 'peer'
             AND assignment_id = ?`,
        )
        .all(args.teamId, args.senderSessionId, assignmentId) as Array<{
        id: string;
        references_json: string | null;
      }>;
      const rawUserRows = db
        .prepare(
          `SELECT id, client_id, agent_meta
           FROM messages
           WHERE session_id = ?
             AND role = 'user'
             AND (
               client_id = ?
               OR (
                 agent_meta IS NOT NULL
                 AND json_valid(agent_meta)
                 AND (
                   json_extract(agent_meta, '$.peerCanonicalClientId') = ?
                   OR json_extract(agent_meta, '$.orcaLeadAssignmentId') = ?
                 )
               )
             )`,
        )
        .all(args.senderSessionId, assignmentId, assignmentId, assignmentId) as Array<{
        id: string;
        client_id: string;
        agent_meta: string | null;
      }>;
      const userRows = rawUserRows.filter((row) => {
        const meta = parseAgentMetaObject(row.agent_meta);
        return meta.orcaLeadAssignmentTeamId === undefined || meta.orcaLeadAssignmentTeamId === args.teamId;
      });
      const updateRefs = db.prepare(
        `UPDATE orca_team_messages SET references_json = ?, change_seq = ? WHERE id = ?`,
      );
      const updateUserMeta = db.prepare(`UPDATE messages SET agent_meta = ? WHERE id = ?`);
      let updatedCount = 0;
      const hasSettlementWrite = args.settlement !== undefined;
      const incomingCoverage = parseLeadAssignmentReportCoverage(args.reportCoverage);
      const removedReportIdSet = new Set(normalizeIdList(args.removeQueuedReportIds));
      if (peerRows.length === 0 && userRows.length === 0) {
        return {
          ok: true,
          updated: false,
          leadAssignmentSettlement: hasSettlementWrite ? (args.settlement ?? null) : null,
          leadAssignmentReportCoverage: incomingCoverage ?? null,
        };
      }
      let prevSettlement: OrcaLeadAssignmentSettlementState | undefined;
      let prevCoverage: OrcaLeadAssignmentReportCoverage | undefined;
      for (const row of peerRows) {
        const prevRefs = parseReferences(row.references_json);
        prevSettlement = mergeLeadAssignmentSettlement(prevSettlement, prevRefs?.leadAssignmentSettlement);
        prevCoverage = mergeLeadAssignmentReportCoverage(prevCoverage, prevRefs?.leadAssignmentReportCoverage);
      }
      for (const row of userRows) {
        const meta = parseAgentMetaObject(row.agent_meta);
        prevSettlement = mergeLeadAssignmentSettlement(
          prevSettlement,
          parseLeadAssignmentSettlement(meta.leadAssignmentSettlement),
        );
        prevCoverage = mergeLeadAssignmentReportCoverage(
          prevCoverage,
          parseLeadAssignmentReportCoverage(meta.leadAssignmentReportCoverage),
        );
      }
      const nextSettlement = hasSettlementWrite
        ? resolveNextLeadAssignmentSettlement(prevSettlement, args.settlement ?? null, args.onlyIfCurrent)
        : prevSettlement;
      const clearedErrorSettlement =
        hasSettlementWrite
        && args.settlement === null
        && args.onlyIfCurrent === 'error_settled'
        && prevSettlement === 'error_settled'
        && !nextSettlement;
      const baseCoverage = clearedErrorSettlement
        ? undefined
        : removedReportIdSet.size > 0 && prevCoverage
          ? parseLeadAssignmentReportCoverage({
              ...(prevCoverage.delivered ? { delivered: true } : {}),
              ...(prevCoverage.queuedReportIds
                ? {
                    queuedReportIds: prevCoverage.queuedReportIds.filter(
                      (id) => !removedReportIdSet.has(id),
                    ),
                  }
                : {}),
            })
          : prevCoverage;
      const nextCoverage = incomingCoverage
        ? mergeLeadAssignmentReportCoverage(baseCoverage, incomingCoverage)
        : baseCoverage;
      for (const row of peerRows) {
        const prevRefs = parseReferences(row.references_json) ?? {};
        const nextRefs: OrcaTeamMessageReferences = { ...prevRefs };
        if (nextSettlement) {
          nextRefs.leadAssignmentSettlement = nextSettlement;
        } else {
          delete nextRefs.leadAssignmentSettlement;
        }
        if (nextCoverage) {
          nextRefs.leadAssignmentReportCoverage = nextCoverage;
        } else {
          delete nextRefs.leadAssignmentReportCoverage;
        }
        const encoded = encodeReferences(nextRefs);
        if (encoded !== row.references_json) {
          const changeSeq = allocateTeamChangeSeq(args.teamId);
          updateRefs.run(encoded, changeSeq, row.id);
          updatedCount += 1;
        }
      }
      for (const row of userRows) {
        const nextMeta = parseAgentMetaObject(row.agent_meta);
        if (nextSettlement) {
          nextMeta.leadAssignmentSettlement = nextSettlement;
        } else {
          delete nextMeta.leadAssignmentSettlement;
        }
        if (nextCoverage) {
          nextMeta.leadAssignmentReportCoverage = nextCoverage;
        } else {
          delete nextMeta.leadAssignmentReportCoverage;
        }
        if (nextSettlement || nextCoverage) {
          nextMeta.orcaLeadAssignmentTeamId = args.teamId;
          nextMeta.orcaLeadAssignmentId = assignmentId;
        } else {
          delete nextMeta.orcaLeadAssignmentTeamId;
          delete nextMeta.orcaLeadAssignmentId;
        }
        const encodedMeta = Object.keys(nextMeta).length > 0 ? JSON.stringify(nextMeta) : null;
        if (encodedMeta !== row.agent_meta) {
          updateUserMeta.run(encodedMeta, row.id);
          updatedCount += 1;
        }
      }
      return {
        ok: true,
        updated: updatedCount > 0,
        leadAssignmentSettlement: nextSettlement ?? null,
        leadAssignmentReportCoverage: nextCoverage ?? null,
      };
    });
  }

  if (args.action === 'getLeadAssignmentSettlements') {
    const assignmentIds = normalizeIdList(args.assignmentIds);
    if (assignmentIds.length === 0) {
      return { ok: true, leadAssignmentSettlements: {} };
    }
    const assignmentIdSet = new Set(assignmentIds);
    const placeholders = assignmentIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT assignment_id, references_json
         FROM orca_team_messages
         WHERE team_id = ?
           AND sender_session_id = ?
           AND channel_kind = 'peer'
           AND assignment_id IN (${placeholders})
           AND references_json IS NOT NULL`,
      )
      .all(args.teamId, args.senderSessionId, ...assignmentIds) as Array<{
      assignment_id: string | null;
      references_json: string | null;
    }>;
    const settlements: Record<string, OrcaLeadAssignmentSettlementState> = {};
    for (const row of rows) {
      const aid = typeof row.assignment_id === 'string' ? row.assignment_id.trim() : '';
      if (!aid) continue;
      const parsed = parseReferences(row.references_json)?.leadAssignmentSettlement;
      if (!parsed) continue;
      const merged = mergeLeadAssignmentSettlement(settlements[aid], parsed);
      if (merged) settlements[aid] = merged;
    }
    const msgRows = db
      .prepare(
        `SELECT client_id, agent_meta
         FROM messages
         WHERE session_id = ?
           AND role = 'user'
           AND agent_meta IS NOT NULL
           AND json_valid(agent_meta)
           AND json_extract(agent_meta, '$.orcaLeadAssignmentTeamId') = ?
           AND json_extract(agent_meta, '$.leadAssignmentSettlement') IS NOT NULL`,
      )
      .all(args.senderSessionId, args.teamId) as Array<{
      client_id: string | null;
      agent_meta: string | null;
    }>;
    for (const row of msgRows) {
      if (!row.agent_meta) continue;
      let meta: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.agent_meta) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        meta = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const aid =
        (typeof meta.orcaLeadAssignmentId === 'string' && meta.orcaLeadAssignmentId.trim())
        || (typeof meta.peerCanonicalClientId === 'string' && meta.peerCanonicalClientId.trim())
        || (typeof row.client_id === 'string' ? row.client_id.trim() : '');
      if (!aid || !assignmentIdSet.has(aid)) continue;
      const parsed = parseLeadAssignmentSettlement(meta.leadAssignmentSettlement);
      if (!parsed) continue;
      const merged = mergeLeadAssignmentSettlement(settlements[aid], parsed);
      if (merged) settlements[aid] = merged;
    }
    return { ok: true, leadAssignmentSettlements: settlements };
  }

  if (args.action === 'getLeadAssignmentReportCoverage') {
    const assignmentIds = args.assignmentIds ? normalizeIdList(args.assignmentIds) : null;
    if (assignmentIds && assignmentIds.length === 0) {
      return { ok: true, leadAssignmentReportCoverages: {} };
    }
    const assignmentIdSet = assignmentIds ? new Set(assignmentIds) : null;
    const rows = assignmentIds
      ? (db
          .prepare(
            `SELECT assignment_id, references_json
             FROM orca_team_messages
             WHERE team_id = ?
               AND sender_session_id = ?
               AND channel_kind = 'peer'
               AND assignment_id IN (${assignmentIds.map(() => '?').join(', ')})
               AND references_json IS NOT NULL`,
          )
          .all(args.teamId, args.senderSessionId, ...assignmentIds) as Array<{
          assignment_id: string | null;
          references_json: string | null;
        }>)
      : (db
          .prepare(
            `SELECT assignment_id, references_json
             FROM orca_team_messages
             WHERE team_id = ?
               AND sender_session_id = ?
               AND channel_kind = 'peer'
               AND assignment_id IS NOT NULL
               AND references_json IS NOT NULL`,
          )
          .all(args.teamId, args.senderSessionId) as Array<{
          assignment_id: string | null;
          references_json: string | null;
        }>);
    const coverages: Record<string, OrcaLeadAssignmentReportCoverage> = {};
    for (const row of rows) {
      const aid = typeof row.assignment_id === 'string' ? row.assignment_id.trim() : '';
      if (!aid) continue;
      const parsed = parseReferences(row.references_json)?.leadAssignmentReportCoverage;
      if (!parsed) continue;
      const merged = mergeLeadAssignmentReportCoverage(coverages[aid], parsed);
      if (merged) coverages[aid] = merged;
    }
    const msgRows = db
      .prepare(
        `SELECT client_id, agent_meta
         FROM messages
         WHERE session_id = ?
           AND role = 'user'
           AND agent_meta IS NOT NULL
           AND json_valid(agent_meta)
           AND json_extract(agent_meta, '$.orcaLeadAssignmentTeamId') = ?
           AND json_extract(agent_meta, '$.leadAssignmentReportCoverage') IS NOT NULL`,
      )
      .all(args.senderSessionId, args.teamId) as Array<{
      client_id: string | null;
      agent_meta: string | null;
    }>;
    for (const row of msgRows) {
      if (!row.agent_meta) continue;
      let meta: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.agent_meta) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        meta = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const aid =
        (typeof meta.orcaLeadAssignmentId === 'string' && meta.orcaLeadAssignmentId.trim())
        || (typeof meta.peerCanonicalClientId === 'string' && meta.peerCanonicalClientId.trim())
        || (typeof row.client_id === 'string' ? row.client_id.trim() : '');
      if (!aid || (assignmentIdSet && !assignmentIdSet.has(aid))) continue;
      const parsed = parseLeadAssignmentReportCoverage(meta.leadAssignmentReportCoverage);
      if (!parsed) continue;
      const merged = mergeLeadAssignmentReportCoverage(coverages[aid], parsed);
      if (merged) coverages[aid] = merged;
    }
    return { ok: true, leadAssignmentReportCoverages: coverages };
  }

  if (args.action === 'getBoardSnapshotPage' || args.action === 'listBoardDelta') {
    try {
      return db.transaction((): OrcaPeerCollabTxResult => {
      const teamRow = db
        .prepare(`SELECT status, created_at, board_change_seq, board_epoch FROM orca_teams WHERE id = ?`)
        .get(args.teamId) as
        | { status?: unknown; created_at?: unknown; board_change_seq?: unknown; board_epoch?: unknown }
        | undefined;
      if (!teamRow) {
        return { ok: false, errorCode: 'TEAM_NOT_FOUND', message: 'Orca team not found' };
      }
      const maxMsgSeqRow = db
        .prepare(`SELECT COALESCE(MAX(change_seq), 0) AS max_seq FROM orca_team_messages WHERE team_id = ?`)
        .get(args.teamId) as { max_seq?: unknown } | undefined;
      const latestSeq = Math.max(Number(teamRow.board_change_seq ?? 0), Number(maxMsgSeqRow?.max_seq ?? 0));
      const boardEpoch = Number(teamRow.board_epoch ?? 1);
      const teamCreatedAt = Number(teamRow.created_at ?? 0);
      const teamStatus = String(teamRow.status ?? 'active');
      const dbInstanceIdsSym = Symbol.for('cindy.orcaPeerCollab.dbInstanceIds');
      const globalHolder = globalThis as Record<symbol, WeakMap<Database.Database, string> | undefined>;
      let dbInstanceMap = globalHolder[dbInstanceIdsSym];
      if (!dbInstanceMap) {
        dbInstanceMap = new WeakMap<Database.Database, string>();
        globalHolder[dbInstanceIdsSym] = dbInstanceMap;
      }
      let dbInstanceId = dbInstanceMap.get(db);
      if (!dbInstanceId) {
        dbInstanceId =
          typeof globalThis.crypto?.randomUUID === 'function'
            ? globalThis.crypto.randomUUID()
            : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
        dbInstanceMap.set(db, dbInstanceId);
      }

      const readAllAuthorizedLinks = (): OrcaTeamLinkRecord[] => {
        const linkRows =
          args.callerRole === 'lead'
            ? (db
                .prepare(
                  `SELECT * FROM orca_team_links WHERE team_id = ? ORDER BY member_a_session_id, member_b_session_id`,
                )
                .all(args.teamId) as Record<string, unknown>[])
            : (db
                .prepare(
                  `SELECT * FROM orca_team_links
                   WHERE team_id = ? AND (member_a_session_id = ? OR member_b_session_id = ?)
                   ORDER BY member_a_session_id, member_b_session_id`,
                )
                .all(args.teamId, args.callerSessionId, args.callerSessionId) as Record<string, unknown>[]);
        return linkRows.map(toLinkRecord);
      };

      const readAuthorizedLinks = (): OrcaTeamLinkRecord[] => {
        if (args.includeLinks === false) return [];
        return readAllAuthorizedLinks();
      };

      const readTotalAuthorizedCount = (): number => {
        const conditions = ['team_id = ?'];
        const params: unknown[] = [args.teamId];
        if (args.channelKind) {
          conditions.push('channel_kind = ?');
          params.push(args.channelKind);
        }
        if (args.callerRole !== 'lead') {
          conditions.push('(sender_session_id = ? OR recipient_session_id = ?)');
          params.push(args.callerSessionId, args.callerSessionId);
        }
        const row = db
          .prepare(`SELECT COUNT(*) AS cnt FROM orca_team_messages WHERE ${conditions.join(' AND ')}`)
          .get(...params) as { cnt?: unknown } | undefined;
        return Number(row?.cnt ?? 0);
      };

      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
          ? Math.min(Math.floor(args.limit), 500)
          : 100;
      const summaryMaxChars =
        typeof args.summaryMaxChars === 'number' && Number.isFinite(args.summaryMaxChars)
          ? Math.min(Math.max(Math.floor(args.summaryMaxChars), 16), 2000)
          : 280;
      const sqlSliceLimit = summaryMaxChars * 2 + 16;
      const selectCols =
        `id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, ` +
        `link_epoch, message_kind, expects_reply, references_json, assignment_id, ` +
        `CASE WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN '' ELSE substr(body, 1, ${sqlSliceLimit}) END AS body, ` +
        `CASE WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN 0 ELSE length(body) END AS body_length, ` +
        `delivery_mode, delivery_status, merged_into_message_id, error_code, error_message, ` +
        `void_notified_at, revision, change_seq, created_at, updated_at`;

      const mapBoundedRows = (rows: Record<string, unknown>[]) => {
        const bodyTruncatedById: Record<string, boolean> = {};
        const records = rows.map((row) => {
          const rec = toMessageRecord(row);
          if (rec.body.length > 0) {
            const { summary, truncated } = formatBoundedSummaryWithTruncation(
              rec.body,
              summaryMaxChars,
              Number(row.body_length ?? 0),
              sqlSliceLimit,
            );
            if (truncated) bodyTruncatedById[rec.id] = true;
            return { ...rec, body: summary };
          }
          return rec;
        });
        return { records, bodyTruncatedById };
      };

      if (args.action === 'getBoardSnapshotPage') {
        const conditions = ['team_id = ?'];
        const params: unknown[] = [args.teamId];
        if (
          args.beforeCursor
          && typeof args.beforeCursor.createdAt === 'number'
          && Number.isFinite(args.beforeCursor.createdAt)
          && typeof args.beforeCursor.id === 'string'
          && args.beforeCursor.id.trim().length > 0
        ) {
          conditions.push('(created_at, id) < (?, ?)');
          params.push(args.beforeCursor.createdAt, args.beforeCursor.id.trim());
        }
        if (args.channelKind) {
          conditions.push('channel_kind = ?');
          params.push(args.channelKind);
        }
        if (args.callerRole !== 'lead') {
          conditions.push('(sender_session_id = ? OR recipient_session_id = ?)');
          params.push(args.callerSessionId, args.callerSessionId);
        }
        params.push(limit + 1);
        const rawRows = db
          .prepare(
            `SELECT ${selectCols}
             FROM orca_team_messages
             WHERE ${conditions.join(' AND ')}
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(...params) as Record<string, unknown>[];
        const hasMore = rawRows.length > limit;
        const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
        const { records, bodyTruncatedById } = mapBoundedRows(pageRows);
        const last = records[records.length - 1];
        const allAuthorizedLinks = args.includeDisconnectPreview ? readAllAuthorizedLinks() : null;
        const links =
          args.includeLinks === false
            ? []
            : (allAuthorizedLinks ?? readAllAuthorizedLinks());
        let disconnectPreviewByPair: Record<string, OrcaPairDisconnectPreview> | undefined;
        if (args.includeDisconnectPreview) {
          const excluded = new Set(normalizeIdList(args.excludeMessageIds));
          const confirmedQueued = new Set(normalizeIdList(args.confirmedQueuedMessageIds));
          const restoredQueueSessions =
            args.restoredQueueSessionIds !== undefined
              ? new Set(normalizeIdList(args.restoredQueueSessionIds))
              : undefined;
          const unavailableQueueSessions = new Set(normalizeIdList(args.unavailableQueueSessionIds));
          const checkedQueueSessions =
            args.checkedQueueSessionIds !== undefined
              ? new Set(normalizeIdList(args.checkedQueueSessionIds))
              : undefined;
          const requestedPairKeys =
            args.disconnectPreviewPairKeys !== undefined
              ? new Set(normalizeIdList(args.disconnectPreviewPairKeys))
              : null;
          const plainQueuedCache = new Map<string, Set<string>>();
          disconnectPreviewByPair = {};
          let hasQueryablePair = false;
          for (const link of allAuthorizedLinks ?? []) {
            if (link.status !== 'active') continue;
            const pairKey = `${link.memberASessionId}::${link.memberBSessionId}`;
            if (requestedPairKeys !== null && !requestedPairKeys.has(pairKey)) continue;
            const sessionUnavailable =
              unavailableQueueSessions.has(link.memberASessionId)
              || unavailableQueueSessions.has(link.memberBSessionId)
              || (checkedQueueSessions !== undefined
                && (!checkedQueueSessions.has(link.memberASessionId)
                  || !checkedQueueSessions.has(link.memberBSessionId)));
            disconnectPreviewByPair[pairKey] = {
              pairKey,
              memberASessionId: link.memberASessionId,
              memberBSessionId: link.memberBSessionId,
              voidableMessageIds: [],
              uncertainMessageIds: [],
              inFlightMessageIds: [],
              ...(sessionUnavailable ? { unavailableReason: 'QUEUE_EVIDENCE_UNAVAILABLE' as const } : {}),
            };
            if (!sessionUnavailable) {
              hasQueryablePair = true;
            }
          }
          if (hasQueryablePair) {
            const activePeerRows =
              args.callerRole === 'lead'
                ? (db
                    .prepare(
                      `SELECT id, team_id, sender_session_id, recipient_session_id, delivery_status
                       FROM orca_team_messages
                       WHERE team_id = ? AND channel_kind = 'peer'
                         AND delivery_status IN ('pending', 'queued')`,
                    )
                    .all(args.teamId) as Record<string, unknown>[])
                : (db
                    .prepare(
                      `SELECT id, team_id, sender_session_id, recipient_session_id, delivery_status
                       FROM orca_team_messages
                       WHERE team_id = ? AND channel_kind = 'peer'
                         AND delivery_status IN ('pending', 'queued')
                         AND (sender_session_id = ? OR recipient_session_id = ?)`,
                    )
                    .all(args.teamId, args.callerSessionId, args.callerSessionId) as Record<string, unknown>[]);
            for (const row of activePeerRows) {
              const pair = orderPair(String(row.sender_session_id), String(row.recipient_session_id));
              if (!pair) continue;
              const pairKey = `${pair[0]}::${pair[1]}`;
              const bucket = disconnectPreviewByPair[pairKey];
              if (!bucket || bucket.unavailableReason) continue;
              const rowId = String(row.id);
              try {
                const cls = classifyDisconnectRow(row, {
                  excluded,
                  confirmedQueued,
                  restoredQueueSessions,
                  plainQueuedCache,
                  strictEvidence: true,
                });
                if (cls === 'voidable') bucket.voidableMessageIds.push(rowId);
                else if (cls === 'uncertain') bucket.uncertainMessageIds.push(rowId);
                else if (cls === 'excluded_in_flight') bucket.inFlightMessageIds.push(rowId);
              } catch (err) {
                if (
                  err instanceof RollbackResultError
                  && !err.payload.ok
                  && err.payload.errorCode === 'QUEUE_EVIDENCE_UNAVAILABLE'
                ) {
                  bucket.voidableMessageIds.length = 0;
                  bucket.uncertainMessageIds.length = 0;
                  bucket.inFlightMessageIds.length = 0;
                  bucket.unavailableReason = 'QUEUE_EVIDENCE_UNAVAILABLE';
                } else {
                  throw err;
                }
              }
            }
            for (const bucket of Object.values(disconnectPreviewByPair)) {
              bucket.voidableMessageIds.sort();
              bucket.uncertainMessageIds.sort();
              bucket.inFlightMessageIds.sort();
            }
          }
        }
        return {
          ok: true,
          boardSnapshot: {
            dbInstanceId,
            teamId: args.teamId,
            teamStatus,
            teamCreatedAt,
            latestSeq,
            boardEpoch,
            messages: records,
            bodyTruncatedById,
            links,
            nextBeforeCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
            hasMore,
            totalAuthorizedCount: readTotalAuthorizedCount(),
            ...(disconnectPreviewByPair ? { disconnectPreviewByPair } : {}),
          },
        };
      }

      let resetReason: OrcaBoardResetReason | undefined;
      if (args.expectedDbInstanceId !== undefined && args.expectedDbInstanceId !== dbInstanceId) {
        resetReason = 'db_instance_changed';
      } else if (args.expectedTeamCreatedAt !== undefined && args.expectedTeamCreatedAt !== teamCreatedAt) {
        resetReason = 'team_recreated';
      } else if (args.expectedBoardEpoch !== undefined && args.expectedBoardEpoch !== boardEpoch) {
        resetReason = 'board_epoch_changed';
      } else if (!Number.isInteger(args.afterSeq) || args.afterSeq < 0 || args.afterSeq > latestSeq) {
        resetReason = 'cursor_out_of_range';
      }

      if (resetReason) {
        return {
          ok: true,
          boardDelta: {
            resetRequired: true,
            resetReason,
            dbInstanceId,
            teamId: args.teamId,
            teamStatus,
            teamCreatedAt,
            latestSeq,
            boardEpoch,
            changes: [],
            bodyTruncatedById: {},
            links: [],
            nextAfterSeq: latestSeq,
            hasMore: false,
            totalAuthorizedCount: 0,
          },
        };
      }

      let rawRows: Record<string, unknown>[] = [];
      if (args.afterSeq < latestSeq) {
        const conditions = ['team_id = ?', 'change_seq > ?'];
        const params: unknown[] = [args.teamId, args.afterSeq];
        if (args.channelKind) {
          conditions.push('channel_kind = ?');
          params.push(args.channelKind);
        }
        if (args.callerRole !== 'lead') {
          conditions.push('(sender_session_id = ? OR recipient_session_id = ?)');
          params.push(args.callerSessionId, args.callerSessionId);
        }
        params.push(limit + 1);
        rawRows = db
          .prepare(
            `SELECT ${selectCols}
             FROM orca_team_messages
             WHERE ${conditions.join(' AND ')}
             ORDER BY change_seq ASC, id ASC
             LIMIT ?`,
          )
          .all(...params) as Record<string, unknown>[];
      }
      const hasMore = rawRows.length > limit;
      const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
      const { records, bodyTruncatedById } = mapBoundedRows(pageRows);
      const last = records[records.length - 1];
      return {
        ok: true,
        boardDelta: {
          resetRequired: false,
          dbInstanceId,
          teamId: args.teamId,
          teamStatus,
          teamCreatedAt,
          latestSeq,
          boardEpoch,
          changes: records,
          bodyTruncatedById,
          links: readAuthorizedLinks(),
          nextAfterSeq: hasMore && last ? last.changeSeq : latestSeq,
          hasMore,
          totalAuthorizedCount: readTotalAuthorizedCount(),
        },
      };
    })();
    } catch (error) {
      if (error instanceof RollbackResultError) return error.payload;
      throw error;
    }
  }

  if (args.action === 'listDirectPeerCorrections') {
    const targetId = typeof args.targetMessageId === 'string' ? args.targetMessageId.trim() : '';
    if (!targetId) {
      return { ok: true, messages: [], bodyTruncatedById: {} };
    }
    const summaryMaxChars =
      typeof args.summaryMaxChars === 'number' && Number.isFinite(args.summaryMaxChars)
        ? Math.min(Math.max(Math.floor(args.summaryMaxChars), 16), 2000)
        : 280;
    const sqlSliceLimit = summaryMaxChars * 2 + 16;
    const conditions = [
      'team_id = ?',
      `channel_kind = 'peer'`,
      `message_kind = 'correction'`,
      'references_json IS NOT NULL',
      `json_extract(references_json, '$.correctsMessageId') = ?`,
    ];
    const queryParams: unknown[] = [args.teamId, targetId];
    if (args.callerRole !== 'lead') {
      conditions.push('(sender_session_id = ? OR recipient_session_id = ?)');
      queryParams.push(args.callerSessionId, args.callerSessionId);
    }
    const rows = db
      .prepare(
        `SELECT
           id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind,
           link_epoch, message_kind, expects_reply, references_json, assignment_id,
           CASE
             WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN ''
             ELSE substr(body, 1, ${sqlSliceLimit})
           END AS body,
           CASE
             WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN 0
             ELSE length(body)
           END AS body_length,
           delivery_mode, delivery_status, merged_into_message_id, error_code,
           CASE
             WHEN delivery_status IN ('cancelled', 'merged', 'voided_disconnected') THEN NULL
             ELSE error_message
           END AS error_message,
           void_notified_at, revision, change_seq, created_at, updated_at
         FROM orca_team_messages
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...queryParams) as Record<string, unknown>[];
    const bodyTruncatedById: Record<string, boolean> = {};
    const messages = rows.map((row) => {
      const rec = toMessageRecord(row);
      if (rec.body.length > 0) {
        const { summary, truncated } = formatBoundedSummaryWithTruncation(
          rec.body,
          summaryMaxChars,
          Number(row.body_length ?? 0),
          sqlSliceLimit,
        );
        if (truncated) bodyTruncatedById[rec.id] = true;
        return { ...rec, body: summary };
      }
      return rec;
    });
    return { ok: true, messages, bodyTruncatedById };
  }

  throw new Error('Unknown orcaPeerCollab transaction action');
}
