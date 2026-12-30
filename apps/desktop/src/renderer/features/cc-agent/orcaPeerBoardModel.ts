import type {
  OrcaBoardClientState,
  OrcaBoardDeliveryStatus,
  OrcaBoardLinkView,
  OrcaBoardLiveQueueEntry,
  OrcaBoardLiveReviewNoticeEntry,
  OrcaBoardMessageSummary,
  OrcaBoardPendingReviewItem,
  OrcaBoardReviewNoticeReceiptSummary,
  OrcaBoardReviewNoticeState,
  OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';
import type { WorkerTeamExistingMember } from './workerTeamDraft';

export const SYSTEM_REVIEW_SENDER_ID = '__orca_system_review__';

export interface PeerBoardMemberInfo {
  sessionId: string;
  workerId: string | null;
  displayName: string;
  disambiguator: string | null;
  role: 'lead' | 'worker';
  computerName: string;
  archived: boolean;
  remote: boolean;
}

export type PeerBoardReceiptTone =
  | 'accepted'
  | 'queued'
  | 'active'
  | 'triggered'
  | 'unknown'
  | 'blocked'
  | 'rejected'
  | 'cancelled'
  | 'merged'
  | 'skipped'
  | 'pending';

export interface PeerBoardReceiptPresentation {
  tone: PeerBoardReceiptTone;
  queuePosition: number | null;
  held: boolean;
  paused: boolean;
  errorCode: string | null;
}

export interface PeerBoardRecipientReviewStatus {
  recipientRole: 'lead' | 'reporter';
  targetSessionId: string;
  clientId: string | null;
  state: OrcaBoardReviewNoticeState | 'triggered';
  receipt: PeerBoardReceiptPresentation;
  updatedAt: number | null;
  liveEntry: OrcaBoardLiveReviewNoticeEntry | null;
}

export interface PeerBoardTimelineMessageItem {
  kind: 'message';
  id: string;
  message: OrcaBoardMessageSummary;
  senderSessionId: string;
  recipientSessionId: string;
  createdAt: number;
  updatedAt: number;
  invalidated: boolean;
  summaryText: string;
  receipt: PeerBoardReceiptPresentation;
  liveEntry: OrcaBoardLiveQueueEntry | null;
  pendingReview: OrcaBoardPendingReviewItem | null;
  unaddressedCorrectionCount: number;
  hasTrace: boolean;
}

export interface PeerBoardTimelineNoticeItem {
  kind: 'review_notice';
  id: string;
  reportMessageId: string;
  correctionMessageId: string;
  senderSessionId: typeof SYSTEM_REVIEW_SENDER_ID;
  recipientSessionId: string;
  recipientRole: 'lead' | 'reporter';
  otherRecipientSessionId: string | null;
  otherRecipientRole: 'lead' | 'reporter';
  createdAt: number;
  updatedAt: number;
  summaryText: string;
  receipt: PeerBoardReceiptPresentation;
  otherReceipt: PeerBoardRecipientReviewStatus | null;
  reportStatus: 'pending_review' | 'resolved';
  resolvedByReportId: string | null;
  correctionMessage: OrcaBoardMessageSummary | null;
  reportMessage: OrcaBoardMessageSummary | null;
  clientId: string | null;
}

export type PeerBoardTimelineItem = PeerBoardTimelineMessageItem | PeerBoardTimelineNoticeItem;

export type PeerBoardStreamFilter = 'all' | 'alerts';

export interface PeerBoardRecipientQueueEntry {
  key: string;
  kind: 'message' | 'review_notice';
  itemId: string;
  messageId: string;
  senderSessionId: string;
  position: number;
  displayPosition: number;
  held: boolean;
  consuming: boolean;
  summaryText: string;
  isCorrection: boolean;
}

export interface PeerBoardRecipientQueueSnapshot {
  sessionId: string;
  busy: boolean;
  paused: boolean;
  restored: boolean | null;
  entries: PeerBoardRecipientQueueEntry[];
}

export interface PeerBoardPoint {
  x: number;
  y: number;
}

export interface PeerBoardMapNodeLayout {
  member: PeerBoardMemberInfo;
  x: number;
  y: number;
  isLead: boolean;
  busy: boolean;
  queueCount: number;
}

export interface PeerBoardMapEdgeLayout {
  id: string;
  fromSessionId: string;
  toSessionId: string;
  path: string;
  kind: 'history' | 'link' | 'primary' | 'secondary' | 'alert';
  unknown: boolean;
  blocked: boolean;
}

export interface PeerBoardMapLayout {
  width: number;
  height: number;
  nodes: PeerBoardMapNodeLayout[];
  nodeBySessionId: Record<string, PeerBoardMapNodeLayout>;
  edges: PeerBoardMapEdgeLayout[];
  triggerPoint: PeerBoardPoint | null;
}

export interface PeerBoardFlowNodeLayout {
  member: PeerBoardMemberInfo;
  side: 'left' | 'right';
  x: number;
  y: number;
  edgeX: number;
  busy: boolean;
  queueCount: number;
}

export interface PeerBoardFlowLayout {
  width: number;
  height: number;
  hubLeft: number;
  hubRight: number;
  hubTop: number;
  hubHeight: number;
  nodes: PeerBoardFlowNodeLayout[];
  nodeBySessionId: Record<string, PeerBoardFlowNodeLayout>;
}

export type PeerBoardEntryEligibility =
  | { status: 'eligible' }
  | { status: 'hidden' };

export function isInvalidatedBoardStatus(status: OrcaBoardDeliveryStatus): boolean {
  return status === 'cancelled' || status === 'merged' || status === 'voided_disconnected';
}

export function resolvePeerBoardEntryEligibility(params: {
  settings: OrcaPeerCollabSettingsView | null;
  existingTeamId?: string;
  existingLeadSessionId?: string;
  existingMembersCount: number;
  showingProgress: boolean;
  leadComputerIsCurrent?: boolean;
  existingMemberHostId?: string | null;
  selfDeviceId?: string | null;
}): PeerBoardEntryEligibility {
  if (params.showingProgress) return { status: 'hidden' };
  if (!params.settings?.effectiveEnabled) return { status: 'hidden' };
  if (!params.existingTeamId || !params.existingTeamId.trim()) return { status: 'hidden' };
  if (!params.existingLeadSessionId || !params.existingLeadSessionId.trim()) return { status: 'hidden' };
  if (params.existingMembersCount <= 0) return { status: 'hidden' };
  if (params.leadComputerIsCurrent === false) return { status: 'hidden' };
  const hostId = params.existingMemberHostId?.trim() || null;
  const selfId = params.selfDeviceId?.trim() || null;
  if (hostId !== null && (selfId === null || hostId !== selfId)) {
    return { status: 'hidden' };
  }
  return { status: 'eligible' };
}

export function buildPeerBoardMembers(params: {
  leadSessionId: string;
  leadName: string;
  leadComputerName: string;
  leadRemote?: boolean;
  existingMembers?: readonly WorkerTeamExistingMember[];
  localDeviceLabel: string;
  resolveDeviceName?: (deviceId: string) => string | null;
  extraSessionIds?: readonly string[];
}): PeerBoardMemberInfo[] {
  const result: PeerBoardMemberInfo[] = [
    {
      sessionId: params.leadSessionId,
      workerId: null,
      displayName: params.leadName.trim() || 'Lead',
      disambiguator: null,
      role: 'lead',
      computerName: params.leadComputerName.trim() || params.localDeviceLabel,
      archived: false,
      remote: Boolean(params.leadRemote),
    },
  ];
  const seen = new Set<string>([params.leadSessionId]);
  const workers = params.existingMembers ?? [];
  for (const member of workers) {
    const sid = member.sessionId?.trim() || member.id.trim();
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    const computerName = member.executionDeviceId
      ? (params.resolveDeviceName?.(member.executionDeviceId) ?? member.executionDeviceId)
      : params.localDeviceLabel;
    result.push({
      sessionId: sid,
      workerId: member.id,
      displayName: member.name.trim() || sid,
      disambiguator: null,
      role: 'worker',
      computerName,
      archived: false,
      remote: member.isRemoteExecution ?? Boolean(member.executionDeviceId),
    });
  }
  for (const extraId of params.extraSessionIds ?? []) {
    const sid = extraId.trim();
    if (!sid || sid === SYSTEM_REVIEW_SENDER_ID || seen.has(sid)) continue;
    seen.add(sid);
    result.push({
      sessionId: sid,
      workerId: null,
      displayName: sid,
      disambiguator: null,
      role: 'worker',
      computerName: params.localDeviceLabel,
      archived: true,
      remote: false,
    });
  }
  const nameCounts = new Map<string, number>();
  for (const m of result) {
    const key = m.displayName.toLocaleLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  return result.map((m) => {
    const key = m.displayName.toLocaleLowerCase();
    if ((nameCounts.get(key) ?? 0) <= 1) return m;
    const suffix = m.sessionId.slice(-6);
    return {
      ...m,
      disambiguator: `${m.computerName} · ${suffix}`,
    };
  });
}

function isSettledOrInvalidatedBoardStatus(status: OrcaBoardDeliveryStatus): boolean {
  return (
    isInvalidatedBoardStatus(status)
    || status === 'accepted'
    || status === 'delivered'
    || status === 'rejected'
  );
}

function computeEffectiveQueuePosition(
  sessionId: string,
  rawPosition: number,
  state: OrcaBoardClientState,
): number {
  const liveQueue = state.liveQueue;
  if (!liveQueue) return Math.max(1, rawPosition + 1);
  let skippedAhead = 0;
  for (const other of Object.values(liveQueue.queuedByMessageId)) {
    if (other.recipientSessionId !== sessionId || other.position >= rawPosition) continue;
    const otherMsg = state.messagesById[other.messageId];
    if (otherMsg && isSettledOrInvalidatedBoardStatus(otherMsg.deliveryStatus)) {
      skippedAhead += 1;
    }
  }
  return Math.max(1, rawPosition - skippedAhead + 1);
}

function receiptFromMessage(
  msg: OrcaBoardMessageSummary,
  state: OrcaBoardClientState,
): { receipt: PeerBoardReceiptPresentation; liveEntry: OrcaBoardLiveQueueEntry | null } {
  const liveQueue = state.liveQueue;
  const rawLive = liveQueue?.queuedByMessageId[msg.id] ?? null;
  const liveEntry = rawLive && !isSettledOrInvalidatedBoardStatus(msg.deliveryStatus)
    ? rawLive
    : null;
  const paused = Boolean(liveQueue?.queuePausedBySession[msg.recipientSessionId]);
  if (msg.deliveryStatus === 'cancelled') {
    return {
      liveEntry: null,
      receipt: { tone: 'cancelled', queuePosition: null, held: false, paused: false, errorCode: msg.errorCode },
    };
  }
  if (msg.deliveryStatus === 'merged') {
    return {
      liveEntry: null,
      receipt: { tone: 'merged', queuePosition: null, held: false, paused: false, errorCode: msg.errorCode },
    };
  }
  if (msg.deliveryStatus === 'voided_disconnected') {
    return {
      liveEntry: null,
      receipt: { tone: 'blocked', queuePosition: null, held: false, paused: false, errorCode: msg.errorCode },
    };
  }
  if (msg.deliveryStatus === 'accepted' || msg.deliveryStatus === 'delivered' || msg.deliveryStatus === 'recorded') {
    return {
      liveEntry: null,
      receipt: { tone: 'accepted', queuePosition: null, held: false, paused: false, errorCode: null },
    };
  }
  if (msg.deliveryStatus === 'rejected') {
    return {
      liveEntry: null,
      receipt: { tone: 'rejected', queuePosition: null, held: false, paused: false, errorCode: msg.errorCode },
    };
  }
  if (msg.deliveryStatus === 'uncertain') {
    return {
      liveEntry,
      receipt: {
        tone: 'unknown',
        queuePosition: liveEntry
          ? computeEffectiveQueuePosition(msg.recipientSessionId, liveEntry.position, state)
          : null,
        held: liveEntry?.held ?? false,
        paused,
        errorCode: msg.errorCode,
      },
    };
  }
  if (msg.deliveryStatus === 'queued' || liveEntry) {
    return {
      liveEntry,
      receipt: {
        tone: 'queued',
        queuePosition: liveEntry
          ? computeEffectiveQueuePosition(msg.recipientSessionId, liveEntry.position, state)
          : null,
        held: liveEntry?.held ?? false,
        paused,
        errorCode: msg.errorCode,
      },
    };
  }
  return {
    liveEntry: null,
    receipt: { tone: 'pending', queuePosition: null, held: false, paused, errorCode: msg.errorCode },
  };
}

function resolveReviewReceiptStatus(params: {
  recipientRole: 'lead' | 'reporter';
  fallbackTargetSessionId: string;
  authoritativeReceipt: OrcaBoardReviewNoticeReceiptSummary | null;
  fallbackReceipt: OrcaBoardReviewNoticeReceiptSummary | null;
  state: OrcaBoardClientState;
}): PeerBoardRecipientReviewStatus {
  const liveQueue = params.state.liveQueue;
  const chosen = params.authoritativeReceipt ?? params.fallbackReceipt;
  const targetSessionId = chosen?.targetSessionId || params.fallbackTargetSessionId;
  const clientId = chosen?.clientId ?? null;
  const liveEntry = clientId && liveQueue
    ? (liveQueue.queuedReviewNoticesByClientId[clientId] ?? null)
    : null;
  const paused = Boolean(liveQueue?.queuePausedBySession[targetSessionId]);

  if (!chosen || chosen.state === 'not_sent') {
    if (liveEntry) {
      return {
        recipientRole: params.recipientRole,
        targetSessionId,
        clientId,
        state: 'queued',
        receipt: {
          tone: 'queued',
          queuePosition: computeEffectiveQueuePosition(targetSessionId, liveEntry.position, params.state),
          held: liveEntry.held,
          paused,
          errorCode: null,
        },
        updatedAt: chosen?.updatedAt ?? null,
        liveEntry,
      };
    }
    return {
      recipientRole: params.recipientRole,
      targetSessionId,
      clientId,
      state: 'triggered',
      receipt: { tone: 'triggered', queuePosition: null, held: false, paused: false, errorCode: chosen?.errorCode ?? null },
      updatedAt: chosen?.updatedAt ?? null,
      liveEntry: null,
    };
  }

  if (chosen.state === 'accepted') {
    return {
      recipientRole: params.recipientRole,
      targetSessionId,
      clientId,
      state: 'accepted',
      receipt: { tone: 'accepted', queuePosition: null, held: false, paused: false, errorCode: null },
      updatedAt: chosen.updatedAt,
      liveEntry: null,
    };
  }

  if (chosen.state === 'active') {
    return {
      recipientRole: params.recipientRole,
      targetSessionId,
      clientId,
      state: 'active',
      receipt: { tone: 'active', queuePosition: null, held: false, paused: false, errorCode: null },
      updatedAt: chosen.updatedAt,
      liveEntry: null,
    };
  }

  if (chosen.state === 'rejected') {
    return {
      recipientRole: params.recipientRole,
      targetSessionId,
      clientId,
      state: 'rejected',
      receipt: { tone: 'rejected', queuePosition: null, held: false, paused: false, errorCode: chosen.errorCode },
      updatedAt: chosen.updatedAt,
      liveEntry: null,
    };
  }

  if (chosen.state === 'skipped_inactive') {
    return {
      recipientRole: params.recipientRole,
      targetSessionId,
      clientId,
      state: 'skipped_inactive',
      receipt: { tone: 'skipped', queuePosition: null, held: false, paused: false, errorCode: chosen.errorCode },
      updatedAt: chosen.updatedAt,
      liveEntry: null,
    };
  }

  if (chosen.state === 'unknown') {
    return {
      recipientRole: params.recipientRole,
      targetSessionId,
      clientId,
      state: 'unknown',
      receipt: {
        tone: 'unknown',
        queuePosition: liveEntry
          ? computeEffectiveQueuePosition(targetSessionId, liveEntry.position, params.state)
          : null,
        held: liveEntry?.held ?? false,
        paused,
        errorCode: chosen.errorCode,
      },
      updatedAt: chosen.updatedAt,
      liveEntry,
    };
  }

  const queueRestored = liveQueue?.queueRestoredBySession[targetSessionId];
  if (liveQueue && queueRestored === true && !liveEntry && params.authoritativeReceipt === null) {
    return {
      recipientRole: params.recipientRole,
      targetSessionId,
      clientId,
      state: 'unknown',
      receipt: { tone: 'unknown', queuePosition: null, held: false, paused, errorCode: chosen.errorCode },
      updatedAt: chosen.updatedAt,
      liveEntry: null,
    };
  }

  return {
    recipientRole: params.recipientRole,
    targetSessionId,
    clientId,
    state: 'queued',
    receipt: {
      tone: 'queued',
      queuePosition: liveEntry
        ? computeEffectiveQueuePosition(targetSessionId, liveEntry.position, params.state)
        : null,
      held: liveEntry?.held ?? false,
      paused,
      errorCode: chosen.errorCode,
    },
    updatedAt: chosen.updatedAt,
    liveEntry,
  };
}

export function buildPeerBoardTimelineItems(params: {
  state: OrcaBoardClientState;
  pendingReviews: readonly OrcaBoardPendingReviewItem[];
  leadSessionId: string;
  filter: PeerBoardStreamFilter;
}): PeerBoardTimelineItem[] {
  const { state, pendingReviews, leadSessionId, filter } = params;
  const pendingByReportId = new Map<string, OrcaBoardPendingReviewItem>();
  for (const item of pendingReviews) {
    pendingByReportId.set(item.report.id, item);
  }

  const messageItems: PeerBoardTimelineMessageItem[] = [];
  for (const id of state.orderedMessageIds) {
    const msg = state.messagesById[id];
    if (!msg) continue;
    const invalidated = isInvalidatedBoardStatus(msg.deliveryStatus);
    const { receipt, liveEntry } = receiptFromMessage(msg, state);
    const pendingReview = msg.channelKind === 'lead_report' ? (pendingByReportId.get(msg.id) ?? null) : null;
    const unaddressedCorrectionCount = pendingReview ? pendingReview.pendingCorrections.length : 0;
    const hasTrace =
      msg.adoptedMessageIds.length > 0
      || msg.correctsMessageId !== null
      || msg.replyToMessageIds.length > 0
      || unaddressedCorrectionCount > 0
      || (msg.reviewNotices !== null && Object.keys(msg.reviewNotices).length > 0);
    messageItems.push({
      kind: 'message',
      id: msg.id,
      message: msg,
      senderSessionId: msg.senderSessionId,
      recipientSessionId: msg.recipientSessionId,
      createdAt: msg.createdAt,
      updatedAt: msg.updatedAt,
      invalidated,
      summaryText: invalidated ? '' : msg.summary,
      receipt,
      liveEntry,
      pendingReview,
      unaddressedCorrectionCount,
      hasTrace,
    });
  }

  const noticeItems: PeerBoardTimelineNoticeItem[] = [];
  const emittedNoticeKeys = new Set<string>();

  const pushPairNotices = (
    reportMsg: OrcaBoardMessageSummary,
    correctionId: string,
    correctionMsg: OrcaBoardMessageSummary | null,
    authoritativePair: OrcaBoardPendingReviewItem['receiptsByCorrectionId'][string] | null,
    fallbackPair: OrcaBoardPendingReviewItem['receiptsByCorrectionId'][string] | null,
    resolvedByReportId: string | null,
  ) => {
    const leadStatus = resolveReviewReceiptStatus({
      recipientRole: 'lead',
      fallbackTargetSessionId: reportMsg.recipientSessionId || leadSessionId,
      authoritativeReceipt: authoritativePair?.lead ?? null,
      fallbackReceipt: fallbackPair?.lead ?? null,
      state,
    });
    const reporterStatus = resolveReviewReceiptStatus({
      recipientRole: 'reporter',
      fallbackTargetSessionId: reportMsg.senderSessionId,
      authoritativeReceipt: authoritativePair?.reporter ?? null,
      fallbackReceipt: fallbackPair?.reporter ?? null,
      state,
    });
    const baseTime = Math.max(
      correctionMsg?.createdAt ?? 0,
      reportMsg.createdAt,
      leadStatus.updatedAt ?? 0,
      reporterStatus.updatedAt ?? 0,
    );
    const summaryText = correctionMsg && !isInvalidatedBoardStatus(correctionMsg.deliveryStatus)
      ? correctionMsg.summary
      : reportMsg.summary;

    const addOne = (self: PeerBoardRecipientReviewStatus, other: PeerBoardRecipientReviewStatus) => {
      if (state.callerRole === 'worker' && self.targetSessionId !== state.callerSessionId) {
        return;
      }
      const key = `notice:${reportMsg.id}:${correctionId}:${self.recipientRole}`;
      if (emittedNoticeKeys.has(key)) return;
      emittedNoticeKeys.add(key);
      noticeItems.push({
        kind: 'review_notice',
        id: key,
        reportMessageId: reportMsg.id,
        correctionMessageId: correctionId,
        senderSessionId: SYSTEM_REVIEW_SENDER_ID,
        recipientSessionId: self.targetSessionId,
        recipientRole: self.recipientRole,
        otherRecipientSessionId: other.targetSessionId,
        otherRecipientRole: other.recipientRole,
        createdAt: self.updatedAt ?? baseTime,
        updatedAt: self.updatedAt ?? baseTime,
        summaryText,
        receipt: self.receipt,
        otherReceipt: other,
        reportStatus: resolvedByReportId ? 'resolved' : 'pending_review',
        resolvedByReportId,
        correctionMessage: correctionMsg,
        reportMessage: reportMsg,
        clientId: self.clientId,
      });
    };

    addOne(leadStatus, reporterStatus);
    if (reporterStatus.targetSessionId !== leadStatus.targetSessionId) {
      addOne(reporterStatus, leadStatus);
    }
  };

  for (const pending of pendingReviews) {
    const reportMsg = state.messagesById[pending.report.id] ?? pending.report;
    const correctionById = new Map<string, OrcaBoardMessageSummary>();
    for (const corr of pending.pendingCorrections) {
      correctionById.set(corr.id, state.messagesById[corr.id] ?? corr);
    }
    const corrIds = new Set<string>([
      ...pending.pendingCorrections.map((c) => c.id),
      ...Object.keys(pending.receiptsByCorrectionId),
    ]);
    for (const corrId of corrIds) {
      pushPairNotices(
        reportMsg,
        corrId,
        correctionById.get(corrId) ?? state.messagesById[corrId] ?? null,
        pending.receiptsByCorrectionId[corrId] ?? null,
        reportMsg.reviewNotices?.[corrId] ?? null,
        pending.resolvedByReportId,
      );
    }
  }

  for (const item of messageItems) {
    if (item.message.channelKind !== 'lead_report' || !item.message.reviewNotices) continue;
    if (pendingByReportId.has(item.message.id)) continue;
    for (const [corrId, pair] of Object.entries(item.message.reviewNotices)) {
      pushPairNotices(
        item.message,
        corrId,
        state.messagesById[corrId] ?? null,
        null,
        pair,
        null,
      );
    }
  }

  const combined: PeerBoardTimelineItem[] = [...messageItems, ...noticeItems];
  combined.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    if (a.kind !== b.kind) return a.kind === 'review_notice' ? -1 : 1;
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });

  if (filter === 'alerts') {
    return combined.filter(
      (item) =>
        item.kind === 'review_notice'
        || (item.kind === 'message' && (item.unaddressedCorrectionCount > 0 || item.message.messageKind === 'correction')),
    );
  }
  return combined;
}

export function computePeerBoardRecipientQueue(params: {
  sessionId: string;
  state: OrcaBoardClientState;
  pendingReviews: readonly OrcaBoardPendingReviewItem[];
}): PeerBoardRecipientQueueSnapshot {
  const { sessionId, state, pendingReviews } = params;
  const liveQueue = state.liveQueue;
  const busy = Boolean(liveQueue?.recipientBusyBySession[sessionId]);
  const paused = Boolean(liveQueue?.queuePausedBySession[sessionId]);
  const restored = liveQueue ? (liveQueue.queueRestoredBySession[sessionId] ?? null) : null;
  if (!liveQueue) {
    return { sessionId, busy, paused, restored, entries: [] };
  }

  const entries: PeerBoardRecipientQueueEntry[] = [];
  for (const entry of Object.values(liveQueue.queuedByMessageId)) {
    if (entry.recipientSessionId !== sessionId) continue;
    const msg = state.messagesById[entry.messageId];
    if (msg && isSettledOrInvalidatedBoardStatus(msg.deliveryStatus)) {
      continue;
    }
    entries.push({
      key: `msg:${entry.messageId}`,
      kind: 'message',
      itemId: entry.messageId,
      messageId: entry.messageId,
      senderSessionId: entry.senderSessionId,
      position: entry.position,
      displayPosition: computeEffectiveQueuePosition(sessionId, entry.position, state),
      held: entry.held,
      consuming: entry.consuming,
      summaryText: msg && !isInvalidatedBoardStatus(msg.deliveryStatus) ? msg.summary : '',
      isCorrection: msg?.messageKind === 'correction',
    });
  }

  const pendingByReportId = new Map<string, OrcaBoardPendingReviewItem>();
  for (const p of pendingReviews) pendingByReportId.set(p.report.id, p);

  for (const notice of Object.values(liveQueue.queuedReviewNoticesByClientId)) {
    if (notice.targetSessionId !== sessionId) continue;
    const pending = pendingByReportId.get(notice.reportMessageId);
    const corr =
      state.messagesById[notice.correctionId]
      ?? pending?.pendingCorrections.find((c) => c.id === notice.correctionId)
      ?? null;
    entries.push({
      key: `notice:${notice.clientId}`,
      kind: 'review_notice',
      itemId: `notice:${notice.reportMessageId}:${notice.correctionId}:${notice.recipientRole}`,
      messageId: notice.correctionId,
      senderSessionId: SYSTEM_REVIEW_SENDER_ID,
      position: notice.position,
      displayPosition: computeEffectiveQueuePosition(sessionId, notice.position, state),
      held: notice.held,
      consuming: notice.consuming,
      summaryText: corr && !isInvalidatedBoardStatus(corr.deliveryStatus) ? corr.summary : '',
      isCorrection: true,
    });
  }

  entries.sort((a, b) => (a.position !== b.position ? a.position - b.position : a.key.localeCompare(b.key)));
  return { sessionId, busy, paused, restored, entries };
}

function pointHitsNodeBox(x: number, y: number, node: PeerBoardMapNodeLayout, extra: number): boolean {
  const halfW = node.isLead ? 74 : 62;
  const topPad = 42;
  const bottomPad = node.isLead ? 88 : 74;
  return (
    Math.abs(x - node.x) < halfW + extra
    && y > node.y - topPad - extra
    && y < node.y + bottomPad + extra
  );
}

function buildAvoidantArc(
  from: PeerBoardMapNodeLayout,
  to: PeerBoardMapNodeLayout,
  allNodes: readonly PeerBoardMapNodeLayout[],
  triggerPoint: PeerBoardPoint | null,
  width: number,
  height: number,
): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distLen = Math.hypot(dx, dy);
  if (distLen < 1) return '';
  const offsets = [28, -28, 0, 74, -74, 132, -132, 198, -198, 270, -270];
  for (const offset of offsets) {
    const cx = (from.x + to.x) / 2 - (dy * offset) / distLen;
    const cy = (from.y + to.y) / 2 + (dx * offset) / distLen;
    const pointAt = (t: number): [number, number] => [
      (1 - t) * (1 - t) * from.x + 2 * t * (1 - t) * cx + t * t * to.x,
      (1 - t) * (1 - t) * from.y + 2 * t * (1 - t) * cy + t * t * to.y,
    ];
    let firstFree = -1;
    let lastFree = -1;
    let valid = true;
    const steps = 80;
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const [px, py] = pointAt(t);
      if (pointHitsNodeBox(px, py, from, 0) || pointHitsNodeBox(px, py, to, 0)) continue;
      if (px < 18 || px > width - 18 || py < 46 || py > height - 38) {
        valid = false;
        break;
      }
      if (
        triggerPoint
        && Math.abs(px - triggerPoint.x) < 76
        && Math.abs(py - triggerPoint.y) < 24
      ) {
        valid = false;
        break;
      }
      for (const other of allNodes) {
        if (other.member.sessionId === from.member.sessionId || other.member.sessionId === to.member.sessionId) {
          continue;
        }
        if (pointHitsNodeBox(px, py, other, 6)) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
      if (firstFree < 0) firstFree = t;
      lastFree = t;
    }
    if (!valid || firstFree < 0 || lastFree <= firstFree) continue;
    const start = pointAt(firstFree);
    const end = pointAt(lastFree);
    const mid = pointAt((firstFree + lastFree) / 2);
    const ctrlX = 2 * mid[0] - (start[0] + end[0]) / 2;
    const ctrlY = 2 * mid[1] - (start[1] + end[1]) / 2;
    return `M${start[0].toFixed(1)} ${start[1].toFixed(1)} Q${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${end[0].toFixed(1)} ${end[1].toFixed(1)}`;
  }
  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2 - 24;
  return `M${from.x.toFixed(1)} ${from.y.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
}

function chooseClearTriggerPoint(
  baseX: number,
  baseY: number,
  perpX: number,
  perpY: number,
  nodes: readonly PeerBoardMapNodeLayout[],
  width: number,
  height: number,
): PeerBoardPoint {
  const clamp = (x: number, y: number): PeerBoardPoint => ({
    x: Math.max(116, Math.min(width - 116, x)),
    y: Math.max(84, Math.min(height - 116, y)),
  });
  const minClearance = (pt: PeerBoardPoint): number => {
    let best = Number.POSITIVE_INFINITY;
    for (const node of nodes) {
      const dist = Math.hypot(pt.x - node.x, pt.y - node.y);
      if (dist < best) best = dist;
    }
    return best;
  };
  const candidates: PeerBoardPoint[] = [
    clamp(baseX, baseY),
    clamp(baseX + perpX * 140, baseY + perpY * 140),
    clamp(baseX - perpX * 140, baseY - perpY * 140),
    clamp(baseX + perpX * 200, baseY + perpY * 200),
    clamp(baseX - perpX * 200, baseY - perpY * 200),
    clamp(width * 0.32, height * 0.28),
    clamp(width * 0.68, height * 0.28),
    clamp(width * 0.32, height * 0.72),
    clamp(width * 0.68, height * 0.72),
  ];
  let bestPoint = candidates[0]!;
  let bestDist = minClearance(bestPoint);
  if (bestDist >= 112) return bestPoint;
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const dist = minClearance(candidate);
    if (dist > bestDist) {
      bestDist = dist;
      bestPoint = candidate;
    }
    if (dist >= 112) return candidate;
  }
  return bestPoint;
}

export function computePeerBoardMapLayout(params: {
  members: readonly PeerBoardMemberInfo[];
  links: readonly OrcaBoardLinkView[];
  items: readonly PeerBoardTimelineItem[];
  focusedItem: PeerBoardTimelineItem | null;
  state: OrcaBoardClientState;
  pendingReviews: readonly OrcaBoardPendingReviewItem[];
}): PeerBoardMapLayout {
  const width = 960;
  const height = 660;
  const workers = params.members.filter((m) => m.role === 'worker');
  const lead = params.members.find((m) => m.role === 'lead') ?? null;

  const nodes: PeerBoardMapNodeLayout[] = [];
  const queueCountOf = (sessionId: string): number =>
    computePeerBoardRecipientQueue({ sessionId, state: params.state, pendingReviews: params.pendingReviews }).entries.length;
  const busyOf = (sessionId: string): boolean => Boolean(params.state.liveQueue?.recipientBusyBySession[sessionId]);

  if (lead) {
    nodes.push({
      member: lead,
      x: width / 2,
      y: height / 2 + 12,
      isLead: true,
      busy: busyOf(lead.sessionId),
      queueCount: queueCountOf(lead.sessionId),
    });
  }

  const count = workers.length;
  if (count > 0) {
    const useTwoRings = count > 8;
    const innerCount = useTwoRings ? Math.min(6, Math.floor(count / 2)) : count;
    const outerCount = count - innerCount;
    for (let idx = 0; idx < count; idx += 1) {
      const worker = workers[idx]!;
      const isOuter = useTwoRings && idx >= innerCount;
      const ringIndex = isOuter ? idx - innerCount : idx;
      const ringTotal = isOuter ? outerCount : innerCount;
      const angleOffset = isOuter ? -Math.PI / 2 + Math.PI / Math.max(1, ringTotal) : -Math.PI / 2;
      const angle = angleOffset + (ringIndex * Math.PI * 2) / Math.max(1, ringTotal);
      const rx = useTwoRings ? (isOuter ? 378 : 228) : (count <= 3 ? 270 : 340);
      const ry = useTwoRings ? (isOuter ? 238 : 148) : (count <= 3 ? 175 : 220);
      const x = Math.max(88, Math.min(width - 88, width / 2 + Math.cos(angle) * rx));
      const y = Math.max(92, Math.min(height - 96, height / 2 + 8 + Math.sin(angle) * ry));
      nodes.push({
        member: worker,
        x,
        y,
        isLead: false,
        busy: busyOf(worker.sessionId),
        queueCount: queueCountOf(worker.sessionId),
      });
    }
  }

  const nodeBySessionId: Record<string, PeerBoardMapNodeLayout> = {};
  for (const node of nodes) {
    nodeBySessionId[node.member.sessionId] = node;
  }

  const focused = params.focusedItem;
  const focusedNotice = focused?.kind === 'review_notice' ? focused : null;
  const focusedMessage =
    focused?.kind === 'message'
      ? focused.message
      : (focusedNotice?.correctionMessage ?? focusedNotice?.reportMessage ?? null);

  let triggerPoint: PeerBoardPoint | null = null;
  if (focusedNotice && focusedMessage) {
    const srcNode = nodeBySessionId[focusedMessage.senderSessionId];
    const dstNode = nodeBySessionId[focusedMessage.recipientSessionId];
    if (srcNode && dstNode) {
      const dx = dstNode.x - srcNode.x;
      const dy = dstNode.y - srcNode.y;
      const len = Math.hypot(dx, dy) || 1;
      const perpX = -dy / len;
      const perpY = dx / len;
      triggerPoint = chooseClearTriggerPoint(
        (srcNode.x + dstNode.x) / 2,
        (srcNode.y + dstNode.y) / 2 - 18,
        perpX,
        perpY,
        nodes,
        width,
        height,
      );
    } else if (lead && nodeBySessionId[lead.sessionId]) {
      const leadNode = nodeBySessionId[lead.sessionId]!;
      triggerPoint = chooseClearTriggerPoint(leadNode.x, leadNode.y - 120, 1, 0, nodes, width, height);
    }
  }

  const edges: PeerBoardMapEdgeLayout[] = [];
  const drawnPairs = new Set<string>();
  const primaryPairKey = focusedMessage
    ? [focusedMessage.senderSessionId, focusedMessage.recipientSessionId].sort().join('::')
    : null;

  for (const link of params.links) {
    if (link.status !== 'active') continue;
    const pairKey = [link.memberASessionId, link.memberBSessionId].sort().join('::');
    if (pairKey === primaryPairKey || drawnPairs.has(pairKey)) continue;
    const a = nodeBySessionId[link.memberASessionId];
    const b = nodeBySessionId[link.memberBSessionId];
    if (!a || !b) continue;
    drawnPairs.add(pairKey);
    const path = buildAvoidantArc(a, b, nodes, triggerPoint, width, height);
    if (!path) continue;
    edges.push({
      id: `link:${link.id}`,
      fromSessionId: link.memberASessionId,
      toSessionId: link.memberBSessionId,
      path,
      kind: 'link',
      unknown: false,
      blocked: false,
    });
  }

  for (const item of params.items) {
    if (item.kind !== 'message') continue;
    const pairKey = [item.senderSessionId, item.recipientSessionId].sort().join('::');
    if (pairKey === primaryPairKey || drawnPairs.has(pairKey)) continue;
    const a = nodeBySessionId[item.senderSessionId];
    const b = nodeBySessionId[item.recipientSessionId];
    if (!a || !b) continue;
    drawnPairs.add(pairKey);
    const path = buildAvoidantArc(a, b, nodes, triggerPoint, width, height);
    if (!path) continue;
    edges.push({
      id: `hist:${pairKey}`,
      fromSessionId: item.senderSessionId,
      toSessionId: item.recipientSessionId,
      path,
      kind: 'history',
      unknown: false,
      blocked: false,
    });
  }

  if (focusedMessage) {
    const a = nodeBySessionId[focusedMessage.senderSessionId];
    const b = nodeBySessionId[focusedMessage.recipientSessionId];
    if (a && b) {
      const path = buildAvoidantArc(a, b, nodes, triggerPoint, width, height);
      if (path) {
        edges.push({
          id: `primary:${focusedMessage.id}`,
          fromSessionId: focusedMessage.senderSessionId,
          toSessionId: focusedMessage.recipientSessionId,
          path,
          kind: focusedNotice ? 'secondary' : 'primary',
          unknown: !focusedNotice && focused?.receipt.tone === 'unknown',
          blocked: !focusedNotice && focused?.receipt.tone === 'blocked',
        });
      }
    }
  }

  if (focusedNotice && triggerPoint) {
    const targetNode = nodeBySessionId[focusedNotice.recipientSessionId];
    if (targetNode) {
      const midX = (triggerPoint.x + targetNode.x) / 2 + (targetNode.x >= triggerPoint.x ? 22 : -22);
      const midY = (triggerPoint.y + targetNode.y) / 2;
      const alertPath = `M${triggerPoint.x.toFixed(1)} ${(triggerPoint.y + 18).toFixed(1)} Q${midX.toFixed(1)} ${midY.toFixed(1)} ${targetNode.x.toFixed(1)} ${(targetNode.y - 26).toFixed(1)}`;
      edges.push({
        id: `alert:${focusedNotice.id}`,
        fromSessionId: SYSTEM_REVIEW_SENDER_ID,
        toSessionId: focusedNotice.recipientSessionId,
        path: alertPath,
        kind: 'alert',
        unknown: focusedNotice.receipt.tone === 'unknown',
        blocked: focusedNotice.receipt.tone === 'rejected',
      });
    }
  }

  return {
    width,
    height,
    nodes,
    nodeBySessionId,
    edges,
    triggerPoint,
  };
}

export function computePeerBoardFlowLayout(params: {
  members: readonly PeerBoardMemberInfo[];
  state: OrcaBoardClientState;
  pendingReviews: readonly OrcaBoardPendingReviewItem[];
}): PeerBoardFlowLayout {
  const width = 960;
  const hubLeft = 312;
  const hubRight = 648;
  const hubHeight = 200;

  const leftMembers: PeerBoardMemberInfo[] = [];
  const rightMembers: PeerBoardMemberInfo[] = [];
  const lead = params.members.find((m) => m.role === 'lead') ?? null;
  const workers = params.members.filter((m) => m.role === 'worker');
  if (lead) rightMembers.push(lead);
  workers.forEach((w, idx) => {
    if (idx % 2 === 0) leftMembers.push(w);
    else rightMembers.push(w);
  });

  const maxRows = Math.max(leftMembers.length, rightMembers.length, 2);
  const rowStep = 76;
  const topOffset = 68;
  const height = Math.max(540, topOffset + maxRows * rowStep + 56);
  const hubTop = Math.round((height - hubHeight) / 2);

  const queueCountOf = (sessionId: string): number =>
    computePeerBoardRecipientQueue({ sessionId, state: params.state, pendingReviews: params.pendingReviews }).entries.length;
  const busyOf = (sessionId: string): boolean => Boolean(params.state.liveQueue?.recipientBusyBySession[sessionId]);

  const nodes: PeerBoardFlowNodeLayout[] = [];
  const nodeBySessionId: Record<string, PeerBoardFlowNodeLayout> = {};

  leftMembers.forEach((member, idx) => {
    const startY = Math.round((height - (leftMembers.length - 1) * rowStep) / 2);
    const y = Math.max(60, startY + idx * rowStep);
    const node: PeerBoardFlowNodeLayout = {
      member,
      side: 'left',
      x: 20,
      y,
      edgeX: 238,
      busy: busyOf(member.sessionId),
      queueCount: queueCountOf(member.sessionId),
    };
    nodes.push(node);
    nodeBySessionId[member.sessionId] = node;
  });

  rightMembers.forEach((member, idx) => {
    const startY = Math.round((height - (rightMembers.length - 1) * rowStep) / 2);
    const y = Math.max(60, startY + idx * rowStep);
    const node: PeerBoardFlowNodeLayout = {
      member,
      side: 'right',
      x: 722,
      y,
      edgeX: 722,
      busy: busyOf(member.sessionId),
      queueCount: queueCountOf(member.sessionId),
    };
    nodes.push(node);
    nodeBySessionId[member.sessionId] = node;
  });

  return {
    width,
    height,
    hubLeft,
    hubRight,
    hubTop,
    hubHeight,
    nodes,
    nodeBySessionId,
  };
}

export function buildBezierConnector(x1: number, y1: number, x2: number, y2: number): string {
  const c1x = x1 + (x2 - x1) * 0.55;
  const c2x = x1 + (x2 - x1) * 0.45;
  return `M${x1.toFixed(1)} ${y1.toFixed(1)} C${c1x.toFixed(1)} ${y1.toFixed(1)} ${c2x.toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}
