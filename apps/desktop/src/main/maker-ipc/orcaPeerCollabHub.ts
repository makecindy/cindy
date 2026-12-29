import { randomUUID } from 'node:crypto';
import {
  isOrcaPeerDeliveryItem,
  isUncertainPeerDeliveryItem,
  type AgentInputQueuedMessage,
  type OrcaPeerMessageKind,
} from '../../shared/agentInputQueue.js';
import type {
  OrcaPeerCollabStore,
  OrcaTeamLinkDecisionSource,
  OrcaTeamLinkRecord,
  OrcaTeamMessageChannelKind,
  OrcaTeamMessageDeliveryMode,
  OrcaTeamMessageRecord,
} from '../localDb/orcaPeerCollabStore.js';
import {
  getActiveTeamByLead,
  getTeamById,
  getTeamByWorkerSession,
  listWorkersByTeamIncludingArchived,
} from '../localDb/orcaTeamStore.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { DispatchOrcaInterAgentMessageResult } from './orcaInterAgentDispatcher.js';
import { isOrcaPeerCollabEnabled } from './orcaPeerCollabMode.js';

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

export interface OrcaPeerOwnQueuedMessageView {
  messageId: string;
  requestId: string;
  position: number;
  status: string;
  revision: number;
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
    }>;
  }): Promise<
    | { ok: true; links: OrcaTeamLinkRecord[]; voidedMessages: OrcaTeamMessageRecord[] }
    | { ok: false; errorCode: string; message: string; lockedPair?: [string, string] }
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
  }): Promise<
    | { ok: true; messages: OrcaTeamMessageRecord[] }
    | { ok: false; errorCode: string; message: string; messages: [] }
  >;
  authorizeSessionQueueRead(targetSessionId: string, callerSessionId?: string): Promise<OrcaPeerAuthVerdict>;
  authorizeOrdinarySessionSend(targetSessionId: string, callerSessionId?: string): Promise<OrcaPeerAuthVerdict>;
}

function isWorkerActiveStatus(status: string | undefined, archived?: boolean): boolean {
  return archived !== true && status !== 'archived' && status !== 'closed' && status !== 'deleted';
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

function peerRawBodyOf(item: AgentInputQueuedMessage): string {
  if (item.origin?.kind === 'orca' && typeof item.origin.displayText === 'string') {
    return item.origin.displayText;
  }
  return item.text;
}

export function createOrcaPeerCollabHub(deps: OrcaPeerCollabHubDeps): OrcaPeerCollabHub {
  const checkEnabled = (): boolean => (deps.isEnabled ?? isOrcaPeerCollabEnabled)();
  const now = (): number => (deps.now ?? Date.now)();
  const pendingDeliveryConfirmations = new Map<
    string,
    { messageId: string; mergedMessageIds?: string[]; confirmedAt: number }
  >();
  const inFlightPeerDispatches = new Set<string>();
  const inFlightPeerSendPromises = new Map<string, Promise<Awaited<ReturnType<OrcaPeerCollabHub['sendPeerMessage']>>>>();
  const inFlightVoidNoticeIds = new Set<string>();

  async function collectDisconnectQueueEvidence(sessionIds: Iterable<string>): Promise<{
    excludeMessageIds: string[];
    confirmedQueuedMessageIds: string[];
  }> {
    const uniqueSessions = [...new Set(sessionIds)].filter((sid) => typeof sid === 'string' && sid.length > 0);
    if (deps.awaitQueuePersistence) {
      for (const sid of uniqueSessions) {
        await deps.awaitQueuePersistence(sid).catch(() => undefined);
      }
    }
    const exclude = new Set<string>([...pendingDeliveryConfirmations.keys(), ...inFlightPeerDispatches]);
    const confirmedQueued = new Set<string>();
    const coordinator = deps.getCoordinator();
    if (coordinator) {
      for (const sid of uniqueSessions) {
        for (const id of coordinator.getInFlightPeerDeliveryClientIds(sid)) {
          exclude.add(id);
        }
        const plain = coordinator.getPlainQueuedPeerDeliveryClientIds(sid);
        if (plain) {
          for (const id of plain) confirmedQueued.add(id);
        }
      }
    }
    for (const id of exclude) confirmedQueued.delete(id);
    return {
      excludeMessageIds: [...exclude],
      confirmedQueuedMessageIds: [...confirmedQueued],
    };
  }

  async function flushPendingDeliveryConfirmations(): Promise<void> {
    if (pendingDeliveryConfirmations.size === 0) return;
    const entries = [...pendingDeliveryConfirmations.values()];
    for (const entry of entries) {
      try {
        const res = await deps.store.finalizeDelivery({
          id: entry.messageId,
          nextStatus: 'accepted',
          allowFromVoidedOrUncertain: true,
          ...(entry.mergedMessageIds?.length ? { mergedMessageIds: entry.mergedMessageIds } : {}),
          now: entry.confirmedAt,
        });
        if (res.ok && pendingDeliveryConfirmations.get(entry.messageId) === entry) {
          pendingDeliveryConfirmations.delete(entry.messageId);
        }
      } catch {
      }
    }
  }

  async function confirmPeerMessageDelivered(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    mode: 'turn' | 'steer' | 'reconcile';
  }): Promise<void> {
    if (!isOrcaPeerDeliveryItem(params.item)) return;
    const messageId = peerMessageIdOf(params.item);
    const mergedMessageIds = params.item.mergedDeliveryClientIds?.length
      ? [...params.item.mergedDeliveryClientIds]
      : undefined;
    pendingDeliveryConfirmations.set(messageId, {
      messageId,
      ...(mergedMessageIds ? { mergedMessageIds } : {}),
      confirmedAt: now(),
    });
    await flushPendingDeliveryConfirmations();
  }

  async function markPeerMessageUncertain(params: {
    sessionId: string;
    item: AgentInputQueuedMessage;
    errorCode?: string;
    errorMessage?: string;
  }): Promise<void> {
    if (!isOrcaPeerDeliveryItem(params.item)) return;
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

  async function emitVoidNoticesOnce(records: OrcaTeamMessageRecord[]): Promise<string[]> {
    if (!deps.notifyVoidedMessages) return [];
    const candidates = records.filter(
      (rec) =>
        rec.deliveryStatus === 'voided_disconnected'
        && rec.voidNotifiedAt === null
        && !inFlightVoidNoticeIds.has(rec.id)
        && !pendingDeliveryConfirmations.has(rec.id),
    );
    if (candidates.length === 0) return [];
    const candidateIds = [...new Set(candidates.map((rec) => rec.id))];
    for (const id of candidateIds) inFlightVoidNoticeIds.add(id);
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
      if (verified.length === 0) return [];
      await deps.notifyVoidedMessages(
        verified.map((rec) => ({
          teamId: rec.teamId,
          messageId: rec.id,
          senderSessionId: rec.senderSessionId,
          recipientSessionId: rec.recipientSessionId,
          reasonCode: rec.errorCode ?? 'LINK_DISCONNECTED',
          reasonMessage: rec.errorMessage ?? 'Peer link was disconnected',
        })),
      );
      const verifiedIds = verified.map((rec) => rec.id);
      await deps.store.markVoidNotified({
        messageIds: verifiedIds,
        now: now(),
      });
      return verifiedIds;
    } catch {
      return [];
    } finally {
      for (const id of candidateIds) inFlightVoidNoticeIds.delete(id);
    }
  }

  async function flushPendingVoidNotices(params?: {
    teamId?: string;
    limit?: number;
  }): Promise<{ notifiedMessageIds: string[] }> {
    if (!checkEnabled() || !deps.notifyVoidedMessages) {
      return { notifiedMessageIds: [] };
    }
    await flushPendingDeliveryConfirmations();
    const pending = await deps.store.listPendingVoidNotices(params);
    const notifiedMessageIds = await emitVoidNoticesOnce(pending);
    return { notifiedMessageIds };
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
    }>;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled' };
    }
    const roster = await deps.resolveTeamById(params.teamId);
    if (!roster || roster.status !== 'active') {
      return { ok: false as const, errorCode: 'TEAM_NOT_ACTIVE', message: 'Orca team is not active' };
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
    const disconnectedSessions = new Set<string>();
    for (const change of params.changes) {
      if (change.action === 'disconnect') {
        disconnectedSessions.add(change.memberASessionId);
        disconnectedSessions.add(change.memberBSessionId);
      }
    }
    const disconnectEvidence = disconnectedSessions.size > 0
      ? await collectDisconnectQueueEvidence(disconnectedSessions)
      : { excludeMessageIds: [...pendingDeliveryConfirmations.keys(), ...inFlightPeerDispatches], confirmedQueuedMessageIds: [] };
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
      now: now(),
    });
    if (!res.ok) {
      return {
        ok: false as const,
        errorCode: res.errorCode,
        message: res.message,
        ...(res.lockedPair ? { lockedPair: res.lockedPair } : {}),
      };
    }
    const voidedMessages = res.voidedMessages ?? [];
    for (const msg of voidedMessages) {
      discardFromCoordinator(msg.recipientSessionId, msg.id);
    }
    await emitVoidNoticesOnce(voidedMessages);
    return {
      ok: true as const,
      links: res.links ?? [],
      voidedMessages,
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

    const reserved = await deps.store.reservePeerMessage({
      teamId: senderCtx.teamId,
      senderSessionId: params.senderSessionId,
      recipientSessionId: params.recipientSessionId,
      requestId: params.requestId,
      messageKind,
      expectsReply,
      ...(replyToMessageIds.length ? { replyToMessageIds } : {}),
      ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
      ...(params.assignmentId !== undefined ? { assignmentId: params.assignmentId } : {}),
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
        targetMsg.assignmentId !== null ? targetMsg.assignmentId : params.assignmentId;
      inFlightPeerDispatches.add(targetMsg.id);
      let dispatchResult: Awaited<ReturnType<OrcaPeerCollabHubDeps['dispatchPeerMessage']>>;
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
      } finally {
        inFlightPeerDispatches.delete(targetMsg.id);
      }

      if (dispatchResult.ok) {
        const nextStatus =
          dispatchResult.mode === 'steered' || dispatchResult.mode === 'dispatched'
            ? 'accepted'
            : dispatchResult.steerFallbackReason === 'STEER_UNCERTAIN'
              ? 'uncertain'
              : 'queued';
        const confirmedAt = now();
        let pendingConfirmEntry: { messageId: string; confirmedAt: number } | undefined;
        if (nextStatus === 'accepted') {
          pendingConfirmEntry = { messageId: targetMsg.id, confirmedAt };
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
          return {
            ok: true as const,
            deduplicated: true,
            message: reservedMsg.id === reconciledMsg.id ? reconciledMsg : reservedMsg,
            effectiveMessage: reconciledMsg,
          };
        }
        if (reconciled.pendingResolution === 'queued') {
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

    const freshFlight = dispatchAndFinalizePeerMessage(reservedMsg, false);
    inFlightPeerSendPromises.set(reservedMsg.id, freshFlight);
    try {
      return await freshFlight;
    } finally {
      if (inFlightPeerSendPromises.get(reservedMsg.id) === freshFlight) {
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
    await flushPendingDeliveryConfirmations();
    await coordinator.ensureQueueRestored(params.targetSessionId).catch(() => undefined);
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
        const voidedToNotify: OrcaTeamMessageRecord[] = [];
        if (regularPeerIds.length > 0) {
          const inspected = await deps.store.inspectPeerQueueItems({
            messageIds: regularPeerIds,
            voidStale: true,
            now: now(),
          });
          for (const entry of inspected) {
            inspectedMap.set(entry.id, { state: entry.state, message: entry.message });
            if (entry.state === 'voided') {
              discardFromCoordinator(params.targetSessionId, entry.id);
              if (entry.message) voidedToNotify.push(entry.message);
            }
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
        await emitVoidNoticesOnce(voidedToNotify);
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
        const isSpecial =
          item.orcaPeerDelivery?.messageKind === 'reply'
          || item.orcaPeerDelivery?.messageKind === 'correction'
          || Boolean(item.orcaPeerDelivery?.replyToMessageId)
          || Boolean(item.orcaPeerDelivery?.replyToMessageIds?.length)
          || Boolean(item.orcaPeerDelivery?.correctsMessageId)
          || Boolean(item.orcaPeerDelivery?.assignmentId);
        ownMessages.push({
          messageId: msgId,
          requestId: record?.requestId ?? '',
          position: totalQueuedCount,
          status: record?.deliveryStatus ?? (uncertain ? 'uncertain' : 'queued'),
          revision: record?.revision ?? item.orcaPeerDelivery?.teamMessageRevision ?? 1,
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
      return { ok: true as const, message: res.message! };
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
    return { voidedMessages };
  }

  async function listTeamMessages(params: {
    teamId: string;
    callerSessionId: string;
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
  }) {
    if (!checkEnabled()) {
      return { ok: false as const, errorCode: 'PEER_COLLAB_DISABLED', message: 'Orca peer collaboration is disabled', messages: [] as [] };
    }
    await flushPendingDeliveryConfirmations();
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
    });
    return { ok: true as const, messages };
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
    flushPendingVoidNotices,
    handleWorkerArchivedOrRemoved,
    listTeamMessages,
    authorizeSessionQueueRead,
    authorizeOrdinarySessionSend,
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
