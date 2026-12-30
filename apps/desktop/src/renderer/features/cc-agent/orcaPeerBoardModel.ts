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
  | 'recorded'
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

export function isUndeliveredTone(tone: PeerBoardReceiptTone): boolean {
  return (
    tone === 'blocked'
    || tone === 'cancelled'
    || tone === 'merged'
    || tone === 'rejected'
    || tone === 'skipped'
  );
}

export type PeerBoardCorrectionStatus =
  | 'pending_review'
  | 'partially_adopted'
  | 'adopted'
  | 'superseded'
  | 'unreferenced';

export interface PeerBoardReviewPair {
  key: string;
  reportMessageId: string;
  correctionMessageId: string;
  reportMessage: OrcaBoardMessageSummary;
  correctionMessage: OrcaBoardMessageSummary | null;
  leadSessionId: string;
  reporterSessionId: string;
  leadStatus: PeerBoardRecipientReviewStatus;
  reporterStatus: PeerBoardRecipientReviewStatus;
  isPending: boolean;
  resolvedByReportId: string | null;
}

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
  restored: boolean | null;
  queueCount: number;
}

export interface PeerBoardMapEdgeLayout {
  id: string;
  fromSessionId: string;
  toSessionId: string;
  path: string;
  endPoint: PeerBoardPoint | null;
  kind: 'history' | 'link' | 'primary' | 'secondary' | 'alert';
  unknown: boolean;
  blocked: boolean;
  recorded: boolean;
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
  restored: boolean | null;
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
  if (msg.deliveryStatus === 'recorded') {
    return {
      liveEntry: null,
      receipt: { tone: 'recorded', queuePosition: null, held: false, paused: false, errorCode: null },
    };
  }
  if (msg.deliveryStatus === 'accepted' || msg.deliveryStatus === 'delivered') {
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

export function getOpenPendingReviews(
  pendingReviews: readonly OrcaBoardPendingReviewItem[],
): OrcaBoardPendingReviewItem[] {
  return pendingReviews.filter((r) => r.pendingCorrections.length > 0);
}

export function classifyCorrectionBoardStatus(params: {
  correctionId: string;
  state: OrcaBoardClientState;
  pendingReviews: readonly OrcaBoardPendingReviewItem[];
}): {
  status: PeerBoardCorrectionStatus;
  pendingReports: OrcaBoardPendingReviewItem[];
  adoptedReportIds: string[];
} {
  const { correctionId, state, pendingReviews } = params;
  const pendingReports = pendingReviews.filter((r) =>
    r.pendingCorrections.some((c) => c.id === correctionId),
  );
  const adoptedIds = new Set<string>();
  for (const r of pendingReviews) {
    if (r.report.adoptedMessageIds.includes(correctionId)) {
      adoptedIds.add(r.report.id);
    }
  }
  for (const msg of Object.values(state.messagesById)) {
    if (msg.channelKind === 'lead_report' && msg.adoptedMessageIds.includes(correctionId)) {
      adoptedIds.add(msg.id);
    }
  }
  const adoptedReportIds = [...adoptedIds];
  if (pendingReports.length > 0 && adoptedReportIds.length > 0) {
    return { status: 'partially_adopted', pendingReports, adoptedReportIds };
  }
  if (pendingReports.length > 0) {
    return { status: 'pending_review', pendingReports, adoptedReportIds };
  }
  if (adoptedReportIds.length > 0) {
    return { status: 'adopted', pendingReports, adoptedReportIds };
  }
  const supersededByCorrection = Object.values(state.messagesById).some(
    (msg) =>
      msg.correctsMessageId === correctionId
      && !isInvalidatedBoardStatus(msg.deliveryStatus),
  );
  const resolvedInPriorReport = pendingReviews.some((r) => {
    if (!r.resolvedByReportId) return false;
    const stateReport = state.messagesById[r.report.id];
    return Boolean(
      r.report.reviewNotices?.[correctionId]
      || stateReport?.reviewNotices?.[correctionId]
      || r.receiptsByCorrectionId[correctionId],
    );
  });
  if (supersededByCorrection || resolvedInPriorReport) {
    return { status: 'superseded', pendingReports, adoptedReportIds };
  }
  return { status: 'unreferenced', pendingReports, adoptedReportIds };
}

function buildReviewPair(params: {
  reportMsg: OrcaBoardMessageSummary;
  correctionId: string;
  correctionMsg: OrcaBoardMessageSummary | null;
  authoritativePair: OrcaBoardPendingReviewItem['receiptsByCorrectionId'][string] | null;
  fallbackPair: OrcaBoardPendingReviewItem['receiptsByCorrectionId'][string] | null;
  isPending: boolean;
  resolvedByReportId: string | null;
  state: OrcaBoardClientState;
  leadSessionId: string;
}): PeerBoardReviewPair {
  const { reportMsg, correctionId, correctionMsg, state, leadSessionId } = params;
  const leadStatus = resolveReviewReceiptStatus({
    recipientRole: 'lead',
    fallbackTargetSessionId: reportMsg.recipientSessionId || leadSessionId,
    authoritativeReceipt: params.authoritativePair?.lead ?? null,
    fallbackReceipt: params.fallbackPair?.lead ?? null,
    state,
  });
  const reporterStatus = resolveReviewReceiptStatus({
    recipientRole: 'reporter',
    fallbackTargetSessionId: reportMsg.senderSessionId,
    authoritativeReceipt: params.authoritativePair?.reporter ?? null,
    fallbackReceipt: params.fallbackPair?.reporter ?? null,
    state,
  });
  return {
    key: `${reportMsg.id}::${correctionId}`,
    reportMessageId: reportMsg.id,
    correctionMessageId: correctionId,
    reportMessage: reportMsg,
    correctionMessage: correctionMsg,
    leadSessionId: leadStatus.targetSessionId,
    reporterSessionId: reporterStatus.targetSessionId,
    leadStatus,
    reporterStatus,
    isPending: params.isPending,
    resolvedByReportId: params.resolvedByReportId,
  };
}

export function resolveReviewPairsForItem(params: {
  focusedItem: PeerBoardTimelineItem | null;
  state: OrcaBoardClientState;
  pendingReviews: readonly OrcaBoardPendingReviewItem[];
  leadSessionId: string;
}): PeerBoardReviewPair[] {
  const { focusedItem, state, pendingReviews, leadSessionId } = params;
  if (!focusedItem) return [];

  if (focusedItem.kind === 'review_notice') {
    const pending = pendingReviews.find((r) => r.report.id === focusedItem.reportMessageId) ?? null;
    const reportMsg = state.messagesById[focusedItem.reportMessageId] ?? pending?.report ?? focusedItem.reportMessage;
    if (!reportMsg) return [];
    const corrMsg =
      state.messagesById[focusedItem.correctionMessageId]
      ?? pending?.pendingCorrections.find((c) => c.id === focusedItem.correctionMessageId)
      ?? focusedItem.correctionMessage;
    const isPending = Boolean(pending?.pendingCorrections.some((c) => c.id === focusedItem.correctionMessageId));
    return [
      buildReviewPair({
        reportMsg,
        correctionId: focusedItem.correctionMessageId,
        correctionMsg: corrMsg,
        authoritativePair: pending?.receiptsByCorrectionId[focusedItem.correctionMessageId] ?? null,
        fallbackPair: reportMsg.reviewNotices?.[focusedItem.correctionMessageId] ?? null,
        isPending,
        resolvedByReportId: pending?.resolvedByReportId ?? focusedItem.resolvedByReportId,
        state,
        leadSessionId,
      }),
    ];
  }

  if (focusedItem.message.channelKind === 'lead_report') {
    const pending = pendingReviews.find((r) => r.report.id === focusedItem.id);
    if (!pending || pending.pendingCorrections.length === 0) return [];
    const reportMsg = state.messagesById[pending.report.id] ?? pending.report;
    return pending.pendingCorrections.map((corr) =>
      buildReviewPair({
        reportMsg,
        correctionId: corr.id,
        correctionMsg: state.messagesById[corr.id] ?? corr,
        authoritativePair: pending.receiptsByCorrectionId[corr.id] ?? null,
        fallbackPair: reportMsg.reviewNotices?.[corr.id] ?? null,
        isPending: true,
        resolvedByReportId: pending.resolvedByReportId,
        state,
        leadSessionId,
      }),
    );
  }

  if (focusedItem.message.messageKind === 'correction' || focusedItem.message.correctsMessageId) {
    const corrId = focusedItem.id;
    const pairs: PeerBoardReviewPair[] = [];
    for (const pending of pendingReviews) {
      const corr = pending.pendingCorrections.find((c) => c.id === corrId);
      if (!corr) continue;
      const reportMsg = state.messagesById[pending.report.id] ?? pending.report;
      pairs.push(
        buildReviewPair({
          reportMsg,
          correctionId: corrId,
          correctionMsg: state.messagesById[corrId] ?? corr,
          authoritativePair: pending.receiptsByCorrectionId[corrId] ?? null,
          fallbackPair: reportMsg.reviewNotices?.[corrId] ?? null,
          isPending: true,
          resolvedByReportId: pending.resolvedByReportId,
          state,
          leadSessionId,
        }),
      );
    }
    return pairs;
  }

  return [];
}

export function resolveAmbientReviewPairs(params: {
  state: OrcaBoardClientState;
  pendingReviews: readonly OrcaBoardPendingReviewItem[];
  leadSessionId: string;
}): PeerBoardReviewPair[] {
  const { state, pendingReviews, leadSessionId } = params;
  const pairs: PeerBoardReviewPair[] = [];
  for (const pending of getOpenPendingReviews(pendingReviews)) {
    const reportMsg = state.messagesById[pending.report.id] ?? pending.report;
    for (const corr of pending.pendingCorrections) {
      pairs.push(
        buildReviewPair({
          reportMsg,
          correctionId: corr.id,
          correctionMsg: state.messagesById[corr.id] ?? corr,
          authoritativePair: pending.receiptsByCorrectionId[corr.id] ?? null,
          fallbackPair: reportMsg.reviewNotices?.[corr.id] ?? null,
          isPending: true,
          resolvedByReportId: pending.resolvedByReportId,
          state,
          leadSessionId,
        }),
      );
    }
  }
  return pairs;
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
    const triggerCreatedAt = Math.max(correctionMsg?.createdAt ?? 0, reportMsg.createdAt);
    const baseTime = Math.max(
      triggerCreatedAt,
      leadStatus.updatedAt ?? 0,
      reporterStatus.updatedAt ?? 0,
    );
    const stableCreatedAt = triggerCreatedAt > 0 ? triggerCreatedAt : baseTime;
    const summaryText =
      correctionMsg && !isInvalidatedBoardStatus(correctionMsg.deliveryStatus)
        ? correctionMsg.summary
        : !isInvalidatedBoardStatus(reportMsg.deliveryStatus)
          ? reportMsg.summary
          : '';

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
        createdAt: stableCreatedAt,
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

  if (state.channelKind !== 'peer') {
    for (const pending of pendingReviews) {
      const reportMsg = state.messagesById[pending.report.id] ?? pending.report;
      const fallbackNotices = {
        ...(pending.report.reviewNotices ?? {}),
        ...(reportMsg.reviewNotices ?? {}),
      };
      const correctionById = new Map<string, OrcaBoardMessageSummary>();
      for (const corr of pending.pendingCorrections) {
        correctionById.set(corr.id, state.messagesById[corr.id] ?? corr);
      }
      const corrIds = new Set<string>([
        ...pending.pendingCorrections.map((c) => c.id),
        ...Object.keys(pending.receiptsByCorrectionId),
        ...Object.keys(fallbackNotices),
      ]);
      for (const corrId of corrIds) {
        const isStillPending = pending.pendingCorrections.some((c) => c.id === corrId);
        const adoptingReportId = !isStillPending && !pending.resolvedByReportId
          ? (
              Object.values(state.messagesById).find(
                (msg) =>
                  msg.channelKind === 'lead_report'
                  && msg.id !== reportMsg.id
                  && msg.createdAt >= reportMsg.createdAt
                  && msg.adoptedMessageIds.includes(corrId),
              )?.id ?? null
            )
          : null;
        const resolvedId = isStillPending
          ? null
          : (pending.resolvedByReportId ?? adoptingReportId);
        pushPairNotices(
          reportMsg,
          corrId,
          correctionById.get(corrId) ?? state.messagesById[corrId] ?? null,
          pending.receiptsByCorrectionId[corrId] ?? null,
          fallbackNotices[corrId] ?? null,
          resolvedId,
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
  }

  const combined: PeerBoardTimelineItem[] = [...messageItems, ...noticeItems];
  combined.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    if (a.kind !== b.kind) return a.kind === 'review_notice' ? -1 : 1;
    if (a.kind === 'review_notice' && b.kind === 'review_notice' && a.recipientRole !== b.recipientRole) {
      return a.recipientRole === 'lead' ? -1 : 1;
    }
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });

  if (filter === 'alerts') {
    const openPendingCorrIds = new Set<string>();
    for (const r of getOpenPendingReviews(pendingReviews)) {
      for (const c of r.pendingCorrections) openPendingCorrIds.add(c.id);
    }
    return combined.filter((item) => {
      if (item.kind === 'review_notice') {
        return (
          item.reportStatus === 'pending_review'
          || isUndeliveredTone(item.receipt.tone)
          || item.receipt.tone === 'unknown'
        );
      }
      return (
        item.unaddressedCorrectionCount > 0
        || openPendingCorrIds.has(item.id)
        || isUndeliveredTone(item.receipt.tone)
        || item.receipt.tone === 'unknown'
      );
    });
  }
  return combined;
}

function safeBellSummary(msg: OrcaBoardMessageSummary | null): string {
  if (!msg || isInvalidatedBoardStatus(msg.deliveryStatus)) {
    return '';
  }
  return msg.summary.trim().replace(/\s+/g, ' ');
}

function compressDistinguishableSnippets(
  entries: ReadonlyArray<{ key: string; text: string }>,
  maxChars: number,
): Record<string, string> {
  const result: Record<string, string> = {};
  const nonEmpty = entries
    .map((entry) => ({ key: entry.key, chars: [...entry.text] }))
    .filter((entry) => entry.chars.length > 0);
  if (nonEmpty.length === 0) {
    return result;
  }

  let lcpLen = 0;
  const distinctTexts = new Set(nonEmpty.map((entry) => entry.chars.join('')));
  if (distinctTexts.size >= 2) {
    const first = nonEmpty[0]!.chars;
    const minLen = nonEmpty.reduce((acc, entry) => Math.min(acc, entry.chars.length), first.length);
    while (lcpLen < minLen && nonEmpty.every((entry) => entry.chars[lcpLen] === first[lcpLen])) {
      lcpLen += 1;
    }
  }

  const trimCommonPrefix = lcpLen >= 6;
  for (const entry of nonEmpty) {
    if (trimCommonPrefix) {
      let start = lcpLen;
      while (start < entry.chars.length && entry.chars[start] === ' ') {
        start += 1;
      }
      const tail = entry.chars.slice(start);
      if (tail.length === 0) {
        const prefixSlice = entry.chars.slice(-Math.max(1, maxChars - 1));
        result[entry.key] = `…${prefixSlice.join('')}`;
      } else if (tail.length > maxChars - 1) {
        result[entry.key] = `…${tail.slice(0, maxChars - 1).join('')}…`;
      } else {
        result[entry.key] = `…${tail.join('')}`;
      }
    } else if (entry.chars.length > maxChars) {
      result[entry.key] = `${entry.chars.slice(0, maxChars).join('')}…`;
    } else {
      result[entry.key] = entry.chars.join('');
    }
  }
  return result;
}

export function buildReviewBellHints(params: {
  pairs: readonly PeerBoardReviewPair[];
  displayNameOf: (sessionId: string) => string;
}): Record<string, string> {
  const { pairs, displayNameOf } = params;
  if (pairs.length === 0) return {};

  const manyReports = new Set(pairs.map((p) => p.reportMessageId)).size > 1;
  const manyCorrections = new Set(pairs.map((p) => p.correctionMessageId)).size > 1;
  const maxPartChars = manyReports && manyCorrections ? 7 : 10;

  const correctionSnippets = manyCorrections
    ? compressDistinguishableSnippets(
        pairs.map((pair) => ({
          key: pair.key,
          text: safeBellSummary(pair.correctionMessage),
        })),
        maxPartChars,
      )
    : {};

  const reportSnippets = manyReports
    ? compressDistinguishableSnippets(
        pairs.map((pair) => ({
          key: pair.key,
          text: safeBellSummary(pair.reportMessage),
        })),
        maxPartChars,
      )
    : {};

  const rawHints = new Map<string, string>();
  for (const pair of pairs) {
    const parts: string[] = [];
    if (manyCorrections) {
      const snippet = correctionSnippets[pair.key] ?? '';
      if (snippet) {
        parts.push(snippet);
      } else if (pair.correctionMessage) {
        parts.push(displayNameOf(pair.correctionMessage.senderSessionId));
      }
    }
    if (manyReports) {
      const snippet = reportSnippets[pair.key] ?? '';
      if (snippet) {
        parts.push(snippet);
      } else {
        parts.push(displayNameOf(pair.reportMessage.senderSessionId));
      }
    }
    rawHints.set(pair.key, parts.filter(Boolean).join(' → '));
  }

  const orderedPairs = [...pairs].sort((a, b) => {
    const aTime = Math.max(a.correctionMessage?.createdAt ?? 0, a.reportMessage.createdAt);
    const bTime = Math.max(b.correctionMessage?.createdAt ?? 0, b.reportMessage.createdAt);
    if (aTime !== bTime) return aTime - bTime;
    return a.key.localeCompare(b.key);
  });

  const groupsByHint = new Map<string, PeerBoardReviewPair[]>();
  for (const pair of orderedPairs) {
    const base = rawHints.get(pair.key) ?? '';
    const list = groupsByHint.get(base) ?? [];
    list.push(pair);
    groupsByHint.set(base, list);
  }

  const finalHints: Record<string, string> = {};
  for (const [base, group] of groupsByHint.entries()) {
    if (base && group.length === 1) {
      finalHints[group[0]!.key] = base;
      continue;
    }
    group.forEach((pair, index) => {
      const ordinal = `#${index + 1}`;
      finalHints[pair.key] = base ? `${base} ${ordinal}` : ordinal;
    });
  }
  return finalHints;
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

  if (state.channelKind !== 'peer') {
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
  truncateRatio = 1,
): { path: string; endPoint: PeerBoardPoint } | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distLen = Math.hypot(dx, dy);
  if (distLen < 1) return null;
  const ratio = Math.max(0.25, Math.min(1, truncateRatio));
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
    const effectiveEnd = firstFree + (lastFree - firstFree) * ratio;
    const start = pointAt(firstFree);
    const end = pointAt(effectiveEnd);
    const mid = pointAt((firstFree + effectiveEnd) / 2);
    const ctrlX = 2 * mid[0] - (start[0] + end[0]) / 2;
    const ctrlY = 2 * mid[1] - (start[1] + end[1]) / 2;
    return {
      path: `M${start[0].toFixed(1)} ${start[1].toFixed(1)} Q${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${end[0].toFixed(1)} ${end[1].toFixed(1)}`,
      endPoint: { x: end[0], y: end[1] },
    };
  }
  const endX = from.x + dx * ratio;
  const endY = from.y + dy * ratio;
  const mx = (from.x + endX) / 2;
  const my = (from.y + endY) / 2 - 24;
  return {
    path: `M${from.x.toFixed(1)} ${from.y.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`,
    endPoint: { x: endX, y: endY },
  };
}

function buildTriggerToLeadAlertArc(
  triggerPoint: PeerBoardPoint,
  leadNode: PeerBoardMapNodeLayout,
  truncateRatio: number,
): { path: string; endPoint: PeerBoardPoint } {
  const dx = leadNode.x - triggerPoint.x;
  const dy = leadNode.y - triggerPoint.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  const chipHalfW = 54;
  const chipHalfH = 17;
  const scaleChip = Math.min(
    Math.abs(ux) > 0.001 ? chipHalfW / Math.abs(ux) : Number.POSITIVE_INFINITY,
    Math.abs(uy) > 0.001 ? chipHalfH / Math.abs(uy) : Number.POSITIVE_INFINITY,
  );
  const startX = triggerPoint.x + ux * (scaleChip + 3);
  const startY = triggerPoint.y + uy * (scaleChip + 3);
  const leadRadius = 36;
  const fullEndX = leadNode.x - ux * leadRadius;
  const fullEndY = leadNode.y - uy * leadRadius;
  const ratio = Math.max(0.3, Math.min(1, truncateRatio));
  const endX = startX + (fullEndX - startX) * ratio;
  const endY = startY + (fullEndY - startY) * ratio;
  const perpX = -uy;
  const perpY = ux;
  const bend = Math.min(26, dist * 0.14) * (dx >= 0 ? 1 : -1);
  const ctrlX = (startX + endX) / 2 + perpX * bend;
  const ctrlY = (startY + endY) / 2 + perpY * bend;
  return {
    path: `M${startX.toFixed(1)} ${startY.toFixed(1)} Q${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`,
    endPoint: { x: endX, y: endY },
  };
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
  const workers = params.members.filter((m) => m.role === 'worker');
  const lead = params.members.find((m) => m.role === 'lead') ?? null;
  const count = workers.length;
  const useTwoRings = count > 8;
  const height = useTwoRings ? 740 : 660;

  const nodes: PeerBoardMapNodeLayout[] = [];
  const queueCountOf = (sessionId: string): number =>
    computePeerBoardRecipientQueue({ sessionId, state: params.state, pendingReviews: params.pendingReviews }).entries.length;
  const busyOf = (sessionId: string): boolean => Boolean(params.state.liveQueue?.recipientBusyBySession[sessionId]);
  const restoredOf = (sessionId: string): boolean | null =>
    params.state.liveQueue ? (params.state.liveQueue.queueRestoredBySession[sessionId] ?? null) : null;

  if (lead) {
    nodes.push({
      member: lead,
      x: width / 2,
      y: height / 2 + (useTwoRings ? 8 : 12),
      isLead: true,
      busy: busyOf(lead.sessionId),
      restored: restoredOf(lead.sessionId),
      queueCount: queueCountOf(lead.sessionId),
    });
  }

  if (count > 0) {
    const innerCount = useTwoRings ? Math.min(6, Math.floor(count / 2)) : count;
    const outerCount = count - innerCount;
    for (let idx = 0; idx < count; idx += 1) {
      const worker = workers[idx]!;
      const isOuter = useTwoRings && idx >= innerCount;
      const ringIndex = isOuter ? idx - innerCount : idx;
      const ringTotal = isOuter ? outerCount : innerCount;
      const angleOffset = isOuter ? -Math.PI / 2 + Math.PI / Math.max(1, ringTotal) : -Math.PI / 2;
      const angle = angleOffset + (ringIndex * Math.PI * 2) / Math.max(1, ringTotal);
      const rx = useTwoRings ? (isOuter ? 396 : 216) : (count <= 3 ? 270 : 340);
      const ry = useTwoRings ? (isOuter ? 274 : 148) : (count <= 3 ? 175 : 220);
      const minY = useTwoRings ? 72 : 92;
      const maxY = useTwoRings ? height - 76 : height - 96;
      const x = Math.max(88, Math.min(width - 88, width / 2 + Math.cos(angle) * rx));
      const y = Math.max(minY, Math.min(maxY, height / 2 + 8 + Math.sin(angle) * ry));
      nodes.push({
        member: worker,
        x,
        y,
        isLead: false,
        busy: busyOf(worker.sessionId),
        restored: restoredOf(worker.sessionId),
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
  const focusedPairs = resolveReviewPairsForItem({
    focusedItem: focused,
    state: params.state,
    pendingReviews: params.pendingReviews,
    leadSessionId: lead?.sessionId ?? '',
  });
  const primaryPair = focusedPairs[0] ?? null;
  const focusedMessage =
    focused?.kind === 'message'
      ? focused.message
      : (focusedNotice?.correctionMessage ?? primaryPair?.correctionMessage ?? focusedNotice?.reportMessage ?? null);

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
    const arc = buildAvoidantArc(a, b, nodes, triggerPoint, width, height);
    if (!arc) continue;
    edges.push({
      id: `link:${link.id}`,
      fromSessionId: link.memberASessionId,
      toSessionId: link.memberBSessionId,
      path: arc.path,
      endPoint: arc.endPoint,
      kind: 'link',
      unknown: false,
      blocked: false,
      recorded: false,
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
    const arc = buildAvoidantArc(a, b, nodes, triggerPoint, width, height);
    if (!arc) continue;
    edges.push({
      id: `hist:${pairKey}`,
      fromSessionId: item.senderSessionId,
      toSessionId: item.recipientSessionId,
      path: arc.path,
      endPoint: arc.endPoint,
      kind: 'history',
      unknown: false,
      blocked: false,
      recorded: false,
    });
  }

  if (focusedMessage) {
    const a = nodeBySessionId[focusedMessage.senderSessionId];
    const b = nodeBySessionId[focusedMessage.recipientSessionId];
    if (a && b) {
      const undelivered = !focusedNotice && Boolean(focused && isUndeliveredTone(focused.receipt.tone));
      const unknown = !focusedNotice && focused?.receipt.tone === 'unknown';
      const recorded = !focusedNotice && focused?.receipt.tone === 'recorded';
      const truncateRatio = undelivered ? 0.56 : unknown ? 0.78 : 1;
      const arc = buildAvoidantArc(a, b, nodes, triggerPoint, width, height, truncateRatio);
      if (arc) {
        edges.push({
          id: `primary:${focusedMessage.id}`,
          fromSessionId: focusedMessage.senderSessionId,
          toSessionId: focusedMessage.recipientSessionId,
          path: arc.path,
          endPoint: arc.endPoint,
          kind: focusedNotice ? 'secondary' : 'primary',
          unknown,
          blocked: undelivered,
          recorded,
        });
      }
    }
  }

  if (focusedNotice && triggerPoint) {
    const leadSession = primaryPair?.leadSessionId || lead?.sessionId || focusedNotice.recipientSessionId;
    const leadNode = nodeBySessionId[leadSession];
    const leadReceiptTone = primaryPair
      ? primaryPair.leadStatus.receipt.tone
      : focusedNotice.recipientRole === 'lead'
        ? focusedNotice.receipt.tone
        : (focusedNotice.otherReceipt?.receipt.tone ?? 'triggered');
    if (leadNode) {
      const leadBlocked = isUndeliveredTone(leadReceiptTone);
      const leadUnknown = leadReceiptTone === 'unknown';
      const truncateRatio = leadBlocked ? 0.58 : leadUnknown ? 0.78 : 1;
      const alertArc = buildTriggerToLeadAlertArc(triggerPoint, leadNode, truncateRatio);
      edges.push({
        id: `alert:${focusedNotice.reportMessageId}:${focusedNotice.correctionMessageId}:lead`,
        fromSessionId: SYSTEM_REVIEW_SENDER_ID,
        toSessionId: leadSession,
        path: alertArc.path,
        endPoint: alertArc.endPoint,
        kind: 'alert',
        unknown: leadUnknown,
        blocked: leadBlocked,
        recorded: false,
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
  bellCountBySession?: Readonly<Record<string, number>>;
}): PeerBoardFlowLayout {
  const width = 960;
  const hubLeft = 312;
  const hubRight = 648;
  const hubHeight = 216;

  const leftMembers: PeerBoardMemberInfo[] = [];
  const rightMembers: PeerBoardMemberInfo[] = [];
  const lead = params.members.find((m) => m.role === 'lead') ?? null;
  const workers = params.members.filter((m) => m.role === 'worker');
  if (lead) rightMembers.push(lead);
  workers.forEach((w, idx) => {
    if (idx % 2 === 0) leftMembers.push(w);
    else rightMembers.push(w);
  });

  const openBellCountBySession: Record<string, number> = {};
  const leadIdFallback = lead?.sessionId ?? '';
  for (const review of getOpenPendingReviews(params.pendingReviews)) {
    const leadSession = review.report.recipientSessionId || leadIdFallback;
    const reporterSession = review.report.senderSessionId;
    const corrCount = review.pendingCorrections.length;
    if (leadSession) {
      openBellCountBySession[leadSession] = (openBellCountBySession[leadSession] ?? 0) + corrCount;
    }
    if (reporterSession) {
      openBellCountBySession[reporterSession] = (openBellCountBySession[reporterSession] ?? 0) + corrCount;
    }
  }

  const bellCountOf = (sessionId: string): number =>
    Math.max(openBellCountBySession[sessionId] ?? 0, params.bellCountBySession?.[sessionId] ?? 0);

  const bottomExtentOf = (sessionId: string): number => {
    const count = bellCountOf(sessionId);
    return count > 0 ? 30 + count * 27 - 3 : 28;
  };

  const stepAfter = (sessionId: string): number => Math.max(88, bottomExtentOf(sessionId) + 28 + 18);

  const measureColumn = (list: readonly PeerBoardMemberInfo[]): { span: number; offsets: number[] } => {
    if (list.length === 0) return { span: 0, offsets: [] };
    const offsets: number[] = [28];
    for (let i = 1; i < list.length; i += 1) {
      offsets.push(offsets[i - 1]! + stepAfter(list[i - 1]!.sessionId));
    }
    const last = list[list.length - 1]!;
    const span = offsets[offsets.length - 1]! + bottomExtentOf(last.sessionId);
    return { span, offsets };
  };

  const leftMetric = measureColumn(leftMembers);
  const rightMetric = measureColumn(rightMembers);
  const height = Math.max(540, Math.max(leftMetric.span, rightMetric.span) + 96);
  const hubTop = Math.round((height - hubHeight) / 2);

  const queueCountOf = (sessionId: string): number =>
    computePeerBoardRecipientQueue({ sessionId, state: params.state, pendingReviews: params.pendingReviews }).entries.length;
  const busyOf = (sessionId: string): boolean => Boolean(params.state.liveQueue?.recipientBusyBySession[sessionId]);
  const restoredOf = (sessionId: string): boolean | null =>
    params.state.liveQueue ? (params.state.liveQueue.queueRestoredBySession[sessionId] ?? null) : null;

  const nodes: PeerBoardFlowNodeLayout[] = [];
  const nodeBySessionId: Record<string, PeerBoardFlowNodeLayout> = {};

  const leftTop = Math.max(32, Math.round((height - leftMetric.span) / 2));
  leftMembers.forEach((member, idx) => {
    const y = leftTop + leftMetric.offsets[idx]!;
    const node: PeerBoardFlowNodeLayout = {
      member,
      side: 'left',
      x: 20,
      y,
      edgeX: 238,
      busy: busyOf(member.sessionId),
      restored: restoredOf(member.sessionId),
      queueCount: queueCountOf(member.sessionId),
    };
    nodes.push(node);
    nodeBySessionId[member.sessionId] = node;
  });

  const rightTop = Math.max(32, Math.round((height - rightMetric.span) / 2));
  rightMembers.forEach((member, idx) => {
    const y = rightTop + rightMetric.offsets[idx]!;
    const node: PeerBoardFlowNodeLayout = {
      member,
      side: 'right',
      x: 722,
      y,
      edgeX: 722,
      busy: busyOf(member.sessionId),
      restored: restoredOf(member.sessionId),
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
