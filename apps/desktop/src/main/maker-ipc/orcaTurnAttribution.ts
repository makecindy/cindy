import { formatOrcaCommunicationMessage } from '@cindy/orca-workflow';
import {
  isOrcaPeerDeliveryItem,
  isUncertainIsolatedQueueItem,
  type AgentInputQueuedMessage,
  type OrcaPeerDelivery,
  type OrcaPeerMessageKind,
} from '../../shared/agentInputQueue.js';

export type DeliveredTurnInputSourceKind =
  | 'user'
  | 'orca-lead'
  | 'orca-peer'
  | 'orca-worker-report'
  | 'session'
  | 'scheduler'
  | 'other';

export interface DeliveredTurnInputPeerMeta {
  readonly messageKind?: OrcaPeerMessageKind;
  readonly expectsReply?: boolean;
  readonly replyToMessageId?: string;
  readonly replyToMessageIds?: readonly string[];
  readonly correctsMessageId?: string;
  readonly assignmentId?: string;
  readonly linkEpoch?: number;
  readonly teamMessageId?: string;
}

export interface DeliveredTurnInput {
  readonly clientId: string;
  readonly delivery: 'turn' | 'steer';
  readonly sourceKind: DeliveredTurnInputSourceKind;
  readonly senderSessionId?: string;
  readonly senderLabel?: string;
  readonly retrySourceClientId?: string;
  readonly mergedClientIds?: readonly string[];
  readonly orcaPeer?: DeliveredTurnInputPeerMeta;
}

export interface ActiveTurnDeliveredSnapshot {
  readonly sessionId: string;
  readonly sessionInstanceId: string | null;
  readonly vendorTurnGeneration: number | null;
  readonly inputs: readonly DeliveredTurnInput[];
  readonly provenanceComplete: boolean;
}

export interface ExplicitTurnReply {
  readonly targetSessionId: string;
  readonly replyToMessageIds: readonly string[];
  readonly delivered: boolean;
  readonly isProgressOnly?: boolean;
}

export interface PeerMissingReplyNotice {
  readonly targetSessionId: string;
  readonly missingClientIds: readonly string[];
  readonly includeFinalText: boolean;
}

export interface LeadObligationSummary {
  readonly primaryClientId: string;
  readonly assignmentId?: string;
  readonly supplementClientIds: readonly string[];
  readonly settled: boolean;
}

export interface OrcaTurnSettlementPlan {
  readonly isPureSinglePeerTurn: boolean;
  readonly purePeerSenderSessionId: string | null;
  readonly canAutoForwardFinalTextToPeer: boolean;
  readonly canDuplicateSingleFinalTextAcrossAssignments: boolean;
  readonly peerObligationsBySender: Readonly<Record<string, readonly string[]>>;
  readonly settledPeerClientIds: readonly string[];
  readonly unsettledPeerClientIds: readonly string[];
  readonly mergedAliasToSurvivor: Readonly<Record<string, string>>;
  readonly peerNotices: readonly PeerMissingReplyNotice[];
  readonly leadObligations: readonly LeadObligationSummary[];
  readonly unsettledLeadObligations: readonly LeadObligationSummary[];
}

export type PeerQueueMergeRejectReason =
  | 'TOO_FEW_ITEMS'
  | 'NON_PEER_ITEM'
  | 'HELD_ITEM'
  | 'UNCERTAIN_ITEM'
  | 'SENDER_MISMATCH'
  | 'SPECIAL_MESSAGE_KIND'
  | 'EXPECTS_REPLY_MISMATCH'
  | 'INDEPENDENT_ASSIGNMENT'
  | 'LINK_EPOCH_MISMATCH';

function isPersistedWorkerOrcaRecord(persistedContent: string): boolean {
  try {
    const parsed = JSON.parse(persistedContent) as { orcaSource?: unknown };
    return parsed?.orcaSource === 'worker';
  } catch {
    return false;
  }
}

export function classifyDeliveredTurnInputSource(
  item: AgentInputQueuedMessage,
): DeliveredTurnInputSourceKind {
  if (isOrcaPeerDeliveryItem(item)) return 'orca-peer';
  if (item.orcaReportDelivery) return 'orca-worker-report';
  if (item.origin?.kind === 'orca') {
    if (item.origin.followUpEvent === true) {
      return 'other';
    }
    if (item.origin.autoBridge || isPersistedWorkerOrcaRecord(item.persistedContent)) {
      return 'orca-worker-report';
    }
    return 'orca-lead';
  }
  if (item.origin?.kind === 'scheduler') return 'scheduler';
  if (item.origin?.kind === 'session') return 'session';
  if (
    item.sourcePlugin
    || item.sharedTaskAuthor
    || item.botTaskCoordination
    || item.feishuGuestScope
    || item.peerInbox
    || item.channelGuestInput
  ) {
    return 'other';
  }
  return 'user';
}

export function classifyDeliveredTurnInput(
  item: AgentInputQueuedMessage,
  delivery: 'turn' | 'steer',
): DeliveredTurnInput {
  const sourceKind = classifyDeliveredTurnInputSource(item);
  const senderSessionId =
    item.origin?.kind === 'orca' || item.origin?.kind === 'session'
      ? item.origin.senderSessionId
      : undefined;
  const senderLabel =
    item.origin?.kind === 'orca'
      ? item.origin.senderLabel
      : item.origin?.kind === 'scheduler'
        ? item.origin.scheduleName
        : undefined;
  const mergedClientIds = item.mergedDeliveryClientIds?.length
    ? [...new Set(item.mergedDeliveryClientIds.filter((id) => id && id !== item.clientId))]
    : undefined;
  const peer = isOrcaPeerDeliveryItem(item) ? item.orcaPeerDelivery : undefined;
  const normalizedReplyIds = peer?.replyToMessageIds?.length
    ? [...new Set(peer.replyToMessageIds.filter((id) => typeof id === 'string' && id.trim().length > 0))]
    : undefined;
  const orcaPeer: DeliveredTurnInputPeerMeta | undefined = peer
    ? {
        ...(peer.messageKind !== undefined ? { messageKind: peer.messageKind } : {}),
        ...(peer.expectsReply !== undefined ? { expectsReply: peer.expectsReply } : {}),
        ...(peer.replyToMessageId !== undefined ? { replyToMessageId: peer.replyToMessageId } : {}),
        ...(normalizedReplyIds?.length ? { replyToMessageIds: normalizedReplyIds } : {}),
        ...(peer.correctsMessageId !== undefined ? { correctsMessageId: peer.correctsMessageId } : {}),
        ...(peer.assignmentId !== undefined ? { assignmentId: peer.assignmentId } : {}),
        ...(peer.linkEpoch !== undefined ? { linkEpoch: peer.linkEpoch } : {}),
        ...(peer.teamMessageId !== undefined ? { teamMessageId: peer.teamMessageId } : {}),
      }
    : undefined;
  const retrySourceClientId =
    (typeof item.retrySourceClientId === 'string' && item.retrySourceClientId.trim().length > 0
      ? item.retrySourceClientId.trim()
      : undefined)
    ?? (typeof item.supersedesUserClientId === 'string' && item.supersedesUserClientId.trim().length > 0
      ? item.supersedesUserClientId.trim()
      : undefined);
  return {
    clientId: item.clientId,
    delivery,
    sourceKind,
    ...(senderSessionId ? { senderSessionId } : {}),
    ...(senderLabel ? { senderLabel } : {}),
    ...(retrySourceClientId ? { retrySourceClientId } : {}),
    ...(mergedClientIds?.length ? { mergedClientIds } : {}),
    ...(orcaPeer ? { orcaPeer } : {}),
  };
}

export function resolveCanonicalLeadAssignmentId(entry: DeliveredTurnInput): string {
  return entry.orcaPeer?.assignmentId ?? entry.retrySourceClientId ?? entry.clientId;
}

export function resolveEnteredLeadAssignmentIds(
  inputs: readonly DeliveredTurnInput[],
  resumedLeadIds?: ReadonlySet<string>,
): string[] {
  const entered = new Set<string>();
  for (const entry of inputs) {
    if (entry.sourceKind !== 'orca-lead' || entry.delivery !== 'turn') continue;
    entered.add(resolveCanonicalLeadAssignmentId(entry));
  }
  for (const entry of inputs) {
    if (entry.sourceKind !== 'orca-lead' || entry.delivery !== 'steer') continue;
    if (entry.orcaPeer?.assignmentId) {
      entered.add(entry.orcaPeer.assignmentId);
    } else if (entered.size === 0 && (resumedLeadIds?.size ?? 0) === 0) {
      entered.add(resolveCanonicalLeadAssignmentId(entry));
    }
  }
  return [...entered];
}

export function isLeadAuthoredOrcaQueueItem(
  item: AgentInputQueuedMessage,
  callerLeadSessionId: string,
): boolean {
  if (item.origin?.kind !== 'orca') return false;
  if (isOrcaPeerDeliveryItem(item)) return false;
  if (item.orcaReportDelivery || item.origin.autoBridge) return false;
  if (isPersistedWorkerOrcaRecord(item.persistedContent)) return false;
  if (item.origin.senderSessionId !== undefined) {
    return item.origin.senderSessionId === callerLeadSessionId;
  }
  return item.origin.senderLabel === 'Lead';
}

export function resolvePrimaryLeadAssignmentClientId(
  snapshot: ActiveTurnDeliveredSnapshot | null | undefined,
): string | undefined {
  if (!snapshot?.inputs.length) return undefined;
  const turnLead = snapshot.inputs.find(
    (entry) => entry.sourceKind === 'orca-lead' && entry.delivery === 'turn',
  );
  if (turnLead) return turnLead.clientId;
  const anyLead = snapshot.inputs.find((entry) => entry.sourceKind === 'orca-lead');
  return anyLead?.clientId;
}

export function validatePeerQueueMerge(
  targets: readonly AgentInputQueuedMessage[],
  opts: { callerSessionId: string; expectedLinkEpoch?: number },
): { ok: true; mergedClientIds: string[] } | { ok: false; reason: PeerQueueMergeRejectReason } {
  if (targets.length < 2) return { ok: false, reason: 'TOO_FEW_ITEMS' };
  const caller = opts.callerSessionId.trim();
  if (!caller) return { ok: false, reason: 'SENDER_MISMATCH' };

  let baselineExpectsReply: boolean | undefined;
  let hasBaselineAssignment = false;
  let baselineAssignmentId = '';
  let baselineEpoch: number | undefined;
  let hasBaselineEpoch = false;
  for (const item of targets) {
    if (!isOrcaPeerDeliveryItem(item) || item.origin?.kind !== 'orca') {
      return { ok: false, reason: 'NON_PEER_ITEM' };
    }
    if (item.held === true) return { ok: false, reason: 'HELD_ITEM' };
    if (isUncertainIsolatedQueueItem(item)) return { ok: false, reason: 'UNCERTAIN_ITEM' };
    if (item.origin.senderSessionId !== caller) {
      return { ok: false, reason: 'SENDER_MISMATCH' };
    }
    const peer = item.orcaPeerDelivery!;
    const itemAssignmentId = peer.assignmentId !== undefined ? peer.assignmentId.trim() : '';
    if (!hasBaselineAssignment) {
      hasBaselineAssignment = true;
      baselineAssignmentId = itemAssignmentId;
    } else if (baselineAssignmentId !== itemAssignmentId) {
      return { ok: false, reason: 'INDEPENDENT_ASSIGNMENT' };
    }
    if (
      peer.messageKind === 'reply'
      || peer.messageKind === 'correction'
      || Boolean(peer.replyToMessageId)
      || Boolean(peer.replyToMessageIds?.length)
      || Boolean(peer.correctsMessageId)
    ) {
      return { ok: false, reason: 'SPECIAL_MESSAGE_KIND' };
    }
    const expectsReply = peer.expectsReply ?? (peer.messageKind !== 'notice');
    if (baselineExpectsReply === undefined) {
      baselineExpectsReply = expectsReply;
    } else if (baselineExpectsReply !== expectsReply) {
      return { ok: false, reason: 'EXPECTS_REPLY_MISMATCH' };
    }
    const itemEpoch = typeof peer.linkEpoch === 'number' && Number.isInteger(peer.linkEpoch) && peer.linkEpoch > 0
      ? peer.linkEpoch
      : undefined;
    if (peer.linkEpoch !== undefined && itemEpoch === undefined) {
      return { ok: false, reason: 'LINK_EPOCH_MISMATCH' };
    }
    if (opts.expectedLinkEpoch !== undefined && itemEpoch !== opts.expectedLinkEpoch) {
      return { ok: false, reason: 'LINK_EPOCH_MISMATCH' };
    }
    if (!hasBaselineEpoch) {
      hasBaselineEpoch = true;
      baselineEpoch = itemEpoch;
    } else if (baselineEpoch !== itemEpoch) {
      return { ok: false, reason: 'LINK_EPOCH_MISMATCH' };
    }
  }

  const survivorId = targets[0]!.clientId;
  const mergedClientIds = [...new Set(
    targets.flatMap((item, index) => [
      ...(item.mergedDeliveryClientIds ?? []),
      ...(index > 0 ? [item.clientId] : []),
    ]),
  )].filter((id) => id !== survivorId);

  return { ok: true, mergedClientIds };
}

function peerInputExpectsReply(entry: DeliveredTurnInput): boolean {
  if (entry.sourceKind !== 'orca-peer' || !entry.senderSessionId) return false;
  const peer = entry.orcaPeer;
  if (!peer) return true;
  if (
    peer.messageKind === 'notice'
    || peer.messageKind === 'reply'
    || peer.messageKind === 'correction'
    || Boolean(peer.replyToMessageId)
    || Boolean(peer.replyToMessageIds?.length)
    || Boolean(peer.correctsMessageId)
  ) {
    return false;
  }
  return peer.expectsReply !== false;
}

export function evaluateOrcaTurnAttribution(params: {
  snapshot: ActiveTurnDeliveredSnapshot;
  explicitReplies?: readonly ExplicitTurnReply[];
  hasExecutableFollowUp?: boolean;
  hasExplicitLeadReport?: boolean;
}): OrcaTurnSettlementPlan {
  const { snapshot } = params;
  const explicitReplies = params.explicitReplies ?? [];
  const hasExecutableFollowUp = params.hasExecutableFollowUp === true;
  const hasExplicitLeadReport = params.hasExplicitLeadReport === true;

  const peerObligationsMap = new Map<string, string[]>();
  const peerObligationOwner = new Map<string, string>();
  const mergedAliasToSurvivor: Record<string, string> = {};
  const distinctAssignmentIds = new Set<string>();

  for (const entry of snapshot.inputs) {
    if (entry.orcaPeer?.assignmentId) {
      distinctAssignmentIds.add(entry.orcaPeer.assignmentId);
    }
    if (entry.mergedClientIds?.length) {
      for (const alias of entry.mergedClientIds) {
        mergedAliasToSurvivor[alias] = entry.clientId;
      }
    }
    if (!peerInputExpectsReply(entry) || !entry.senderSessionId) continue;
    const list = peerObligationsMap.get(entry.senderSessionId) ?? [];
    if (!list.includes(entry.clientId)) {
      list.push(entry.clientId);
      peerObligationsMap.set(entry.senderSessionId, list);
      peerObligationOwner.set(entry.clientId, entry.senderSessionId);
    }
  }

  const settledPeerSet = new Set<string>();
  for (const reply of explicitReplies) {
    if (!reply.delivered || reply.isProgressOnly) continue;
    for (const rawTargetId of reply.replyToMessageIds) {
      const canonicalId = peerObligationOwner.has(rawTargetId)
        ? rawTargetId
        : mergedAliasToSurvivor[rawTargetId];
      if (!canonicalId) continue;
      if (peerObligationOwner.get(canonicalId) !== reply.targetSessionId) continue;
      settledPeerSet.add(canonicalId);
    }
  }

  const leadGroups = new Map<string, { primaryClientId: string; assignmentId?: string; supplementClientIds: string[] }>();
  for (const entry of snapshot.inputs) {
    if (entry.sourceKind !== 'orca-lead') continue;
    const senderKey = entry.senderSessionId ?? '__lead__';
    const assignmentKey = entry.orcaPeer?.assignmentId ? `${senderKey}::${entry.orcaPeer.assignmentId}` : senderKey;
    const existing = leadGroups.get(assignmentKey);
    if (!existing) {
      leadGroups.set(assignmentKey, {
        primaryClientId: entry.clientId,
        ...(entry.orcaPeer?.assignmentId ? { assignmentId: entry.orcaPeer.assignmentId } : {}),
        supplementClientIds: [],
      });
    } else if (entry.clientId !== existing.primaryClientId && !existing.supplementClientIds.includes(entry.clientId)) {
      existing.supplementClientIds.push(entry.clientId);
    }
  }

  const leadObligations: LeadObligationSummary[] = [...leadGroups.values()].map((group) => ({
    primaryClientId: group.primaryClientId,
    ...(group.assignmentId ? { assignmentId: group.assignmentId } : {}),
    supplementClientIds: group.supplementClientIds,
    settled: hasExplicitLeadReport && leadGroups.size === 1,
  }));
  const unsettledLeadObligations = leadObligations.filter((item) => !item.settled);

  const uniquePeerSenders = new Set(
    snapshot.inputs
      .filter((entry) => entry.sourceKind === 'orca-peer' && Boolean(entry.senderSessionId))
      .map((entry) => entry.senderSessionId!),
  );
  const allInputsFromSinglePeer =
    snapshot.provenanceComplete
    && snapshot.inputs.length > 0
    && uniquePeerSenders.size === 1
    && snapshot.inputs.every(
      (entry) => entry.sourceKind === 'orca-peer' && entry.senderSessionId === [...uniquePeerSenders][0],
    );
  const purePeerSenderSessionId = allInputsFromSinglePeer ? [...uniquePeerSenders][0]! : null;
  const hasPurePeerObligation =
    purePeerSenderSessionId !== null && (peerObligationsMap.get(purePeerSenderSessionId)?.length ?? 0) > 0;
  const hasMultipleDistinctAssignments =
    distinctAssignmentIds.size > 1 || leadObligations.length > 1;
  const isPureSinglePeerTurn =
    allInputsFromSinglePeer && hasPurePeerObligation && !hasMultipleDistinctAssignments;
  const canAutoForwardFinalTextToPeer = isPureSinglePeerTurn && settledPeerSet.size === 0;

  const peerObligationsBySender: Record<string, readonly string[]> = {};
  const unsettledPeerClientIds: string[] = [];
  const peerNotices: PeerMissingReplyNotice[] = [];

  for (const [senderId, ids] of peerObligationsMap.entries()) {
    peerObligationsBySender[senderId] = ids;
    const missing = ids.filter((id) => !settledPeerSet.has(id));
    unsettledPeerClientIds.push(...missing);
    if (missing.length > 0 && !hasExecutableFollowUp) {
      peerNotices.push({
        targetSessionId: senderId,
        missingClientIds: missing,
        includeFinalText: canAutoForwardFinalTextToPeer && senderId === purePeerSenderSessionId,
      });
    }
  }

  return {
    isPureSinglePeerTurn,
    purePeerSenderSessionId,
    canAutoForwardFinalTextToPeer,
    canDuplicateSingleFinalTextAcrossAssignments: false,
    peerObligationsBySender,
    settledPeerClientIds: [...settledPeerSet],
    unsettledPeerClientIds,
    mergedAliasToSurvivor,
    peerNotices,
    leadObligations,
    unsettledLeadObligations,
  };
}

export function formatOrcaPeerAgentText(params: {
  clientId: string;
  senderLabel: string;
  rawContent: string;
  workerId?: string;
  peer?: OrcaPeerDelivery;
}): string {
  const details: string[] = [`message_id: ${params.clientId}`];
  if (params.workerId) details.push(`worker_id: ${params.workerId}`);
  if (params.peer?.messageKind) details.push(`kind: ${params.peer.messageKind}`);
  const replyIds = params.peer?.replyToMessageIds?.length
    ? [...new Set(params.peer.replyToMessageIds.filter(Boolean))]
    : params.peer?.replyToMessageId
      ? [params.peer.replyToMessageId]
      : [];
  if (replyIds.length > 0) details.push(`reply_to: ${replyIds.join(',')}`);
  if (params.peer?.correctsMessageId) details.push(`corrects: ${params.peer.correctsMessageId}`);
  if (params.peer?.assignmentId) details.push(`assignment_id: ${params.peer.assignmentId}`);
  return `[From Orca Peer ${params.senderLabel} (${details.join(', ')})]\n${params.rawContent}`;
}

export function rebuildQueuedOrcaPeerMessage(
  entry: AgentInputQueuedMessage,
  rawContent: string,
): AgentInputQueuedMessage {
  const senderLabel = entry.origin?.kind === 'orca' ? entry.origin.senderLabel : 'Peer';
  const agentMessageText = formatOrcaPeerAgentText({
    clientId: entry.clientId,
    senderLabel,
    rawContent,
    peer: entry.orcaPeerDelivery,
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
      ? { origin: { ...entry.origin, displayText: rawContent } }
      : {}),
  };
}
