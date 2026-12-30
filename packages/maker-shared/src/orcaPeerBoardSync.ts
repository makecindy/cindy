export type OrcaBoardCallerRole = 'lead' | 'worker';
export type OrcaBoardChannelKind = 'peer' | 'lead_report';
export type OrcaBoardMessageKind = 'request' | 'notice' | 'reply' | 'correction' | 'report';
export type OrcaBoardDeliveryMode = 'queue' | 'steer';
export type OrcaBoardDeliveryStatus =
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

export type OrcaBoardReviewNoticeState =
  | 'not_sent'
  | 'queued'
  | 'active'
  | 'accepted'
  | 'skipped_inactive'
  | 'rejected'
  | 'unknown';

export type OrcaBoardResetReason =
  | 'account_scope_changed'
  | 'host_instance_changed'
  | 'sync_epoch_changed'
  | 'db_instance_changed'
  | 'team_recreated'
  | 'board_epoch_changed'
  | 'channel_scope_changed'
  | 'cursor_out_of_range'
  | 'team_deleted'
  | 'feature_disabled'
  | 'unauthorized';

export interface OrcaBoardPageCursor {
  createdAt: number;
  id: string;
}

export interface OrcaBoardSyncCursor {
  accountScopeId: string;
  hostInstanceId: string;
  dbInstanceId: string;
  syncEpoch: number;
  teamId: string;
  teamCreatedAt: number;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  channelKind: OrcaBoardChannelKind | null;
  boardEpoch: number;
  afterSeq: number;
}

export interface OrcaBoardReviewNoticeReceiptSummary {
  clientId: string;
  targetSessionId: string;
  state: OrcaBoardReviewNoticeState;
  errorCode: string | null;
  updatedAt: number | null;
}

export interface OrcaBoardReviewNoticePairSummary {
  lead: OrcaBoardReviewNoticeReceiptSummary | null;
  reporter: OrcaBoardReviewNoticeReceiptSummary | null;
}

export interface OrcaBoardLinkView {
  id: string;
  teamId: string;
  memberASessionId: string;
  memberBSessionId: string;
  status: 'active' | 'disconnected';
  decisionSource: 'user' | 'lead';
  linkEpoch: number;
  createdAt: number;
  updatedAt: number;
}

export interface OrcaBoardMessageSummary {
  id: string;
  teamId: string;
  senderSessionId: string;
  recipientSessionId: string;
  requestId: string;
  channelKind: OrcaBoardChannelKind;
  linkEpoch: number | null;
  messageKind: OrcaBoardMessageKind;
  expectsReply: boolean;
  replyToMessageIds: string[];
  correctsMessageId: string | null;
  adoptedMessageIds: string[];
  assignmentId: string | null;
  summary: string;
  bodyTruncated: boolean;
  deliveryMode: OrcaBoardDeliveryMode;
  deliveryStatus: OrcaBoardDeliveryStatus;
  mergedIntoMessageId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  voidNotifiedAt: number | null;
  revision: number;
  changeSeq: number;
  createdAt: number;
  updatedAt: number;
  reviewNotices: Record<string, OrcaBoardReviewNoticePairSummary> | null;
}

export interface OrcaBoardLiveQueueEntry {
  messageId: string;
  recipientSessionId: string;
  senderSessionId: string;
  position: number;
  deliveryMode: OrcaBoardDeliveryMode;
  mergedMessageIds: string[];
  held: boolean;
  consuming: boolean;
  editable: boolean;
  cancellable: boolean;
  mergeable: boolean;
}

export interface OrcaBoardLiveReviewNoticeEntry {
  clientId: string;
  reportMessageId: string;
  correctionId: string;
  recipientRole: 'lead' | 'reporter';
  targetSessionId: string;
  position: number;
  deliveryMode: OrcaBoardDeliveryMode;
  held: boolean;
  consuming: boolean;
}

export interface OrcaBoardLiveQueueOverlay {
  teamId: string;
  accountScopeId: string;
  hostInstanceId: string;
  syncEpoch: number;
  liveQueueSeq: number;
  recipientBusyBySession: Record<string, boolean>;
  queuePausedBySession: Record<string, boolean>;
  queueRestoredBySession: Record<string, boolean>;
  queuedByMessageId: Record<string, OrcaBoardLiveQueueEntry>;
  queuedReviewNoticesByClientId: Record<string, OrcaBoardLiveReviewNoticeEntry>;
  updatedAt: number;
}

export type OrcaBoardDisconnectPreviewUnavailableReason = 'QUEUE_EVIDENCE_UNAVAILABLE';

export interface OrcaBoardPairRef {
  memberASessionId: string;
  memberBSessionId: string;
}

export interface OrcaBoardPairDisconnectPreview {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  voidableMessageIds: string[];
  uncertainMessageIds: string[];
  inFlightMessageIds: string[];
  unavailableReason?: OrcaBoardDisconnectPreviewUnavailableReason;
}

export interface OrcaBoardLinkExpectedState {
  status: 'none' | 'active' | 'disconnected';
  linkEpoch: number;
  decisionSource?: 'user' | 'lead' | null;
}

export interface OrcaBoardLinkChangeInput {
  memberASessionId: string;
  memberBSessionId: string;
  action: 'connect' | 'disconnect';
  expectedLink?: OrcaBoardLinkExpectedState;
  expectedVoidableMessageIds?: string[];
  expectedUncertainMessageIds?: string[];
}

export interface OrcaBoardLinkPreconditionConflict {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  reason: 'link_changed' | 'disconnect_impact_changed';
  actualLink: {
    status: 'none' | 'active' | 'disconnected';
    linkEpoch: number;
    decisionSource: 'user' | 'lead' | null;
  };
  actualVoidableMessageIds: string[];
  actualUncertainMessageIds: string[];
  actualInFlightMessageIds: string[];
}

export interface OrcaBoardSnapshotResponse {
  ok: true;
  cursor: OrcaBoardSyncCursor;
  teamStatus: string;
  messages: OrcaBoardMessageSummary[];
  links: OrcaBoardLinkView[];
  requestedBeforeCursor?: OrcaBoardPageCursor | null;
  nextBeforeCursor: OrcaBoardPageCursor | null;
  hasMore: boolean;
  totalAuthorizedCount: number;
  liveQueue?: OrcaBoardLiveQueueOverlay;
  disconnectPreviewByPair?: Record<string, OrcaBoardPairDisconnectPreview>;
}

export interface OrcaBoardDeltaResponse {
  ok: true;
  resetRequired: boolean;
  resetReason?: OrcaBoardResetReason;
  cursor: OrcaBoardSyncCursor;
  teamStatus: string;
  changes: OrcaBoardMessageSummary[];
  links: OrcaBoardLinkView[] | null;
  hasMore: boolean;
  totalAuthorizedCount: number;
}

export interface OrcaBoardMessageDetailResponse {
  ok: true;
  message: OrcaBoardMessageSummary & { body: string };
  adoptedMessages: OrcaBoardMessageSummary[];
  corrections: OrcaBoardMessageSummary[];
}

export interface OrcaBoardLiveQueueResponse {
  ok: true;
  liveQueue: OrcaBoardLiveQueueOverlay;
}

export interface OrcaBoardPendingReviewItem {
  report: OrcaBoardMessageSummary;
  pendingCorrections: OrcaBoardMessageSummary[];
  resolvedByReportId: string | null;
  receiptsByCorrectionId: Record<string, OrcaBoardReviewNoticePairSummary>;
}

export interface OrcaBoardPendingReviewsResponse {
  ok: true;
  reviews: OrcaBoardPendingReviewItem[];
}

export interface OrcaBoardSetTeamLinksResponse {
  ok: true;
  links: OrcaBoardLinkView[];
  voidedMessageIds: string[];
  preconditionsEnforced?: boolean;
}

export interface OrcaBoardErrorResponse {
  ok: false;
  errorCode: string;
  message: string;
  conflicts?: OrcaBoardLinkPreconditionConflict[];
}

export interface OrcaPeerCollabSettingsView {
  enabled: boolean;
  effectiveEnabled: boolean;
  envMode: 'on' | 'off' | 'unset';
  isCustomized: boolean;
  defaults: {
    enabled: boolean;
  };
}

export interface OrcaBoardChangeEvent {
  kind: 'message_changed' | 'links_changed' | 'queue_changed' | 'team_reset' | 'enabled' | 'disabled';
  teamId: string | null;
  sessionId?: string | null;
  messageId?: string | null;
  latestSeq?: number | null;
  boardEpoch?: number | null;
  hostInstanceId: string;
  syncEpoch: number;
  emittedAt: number;
}

export interface OrcaBoardClientScope {
  accountScopeId: string;
  teamId: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  channelKind?: OrcaBoardChannelKind | null;
}

export interface OrcaBoardClientState {
  accountScopeId: string;
  teamId: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  channelKind?: OrcaBoardChannelKind | null;
  teamStatus: string | null;
  cursor: OrcaBoardSyncCursor | null;
  messagesById: Record<string, OrcaBoardMessageSummary>;
  pendingOutOfWindowById: Record<string, OrcaBoardMessageSummary>;
  orderedMessageIds: string[];
  links: OrcaBoardLinkView[];
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  nextBeforeCursor: OrcaBoardPageCursor | null;
  hasMoreHistory: boolean;
  hasMoreDelta: boolean;
  totalAuthorizedCount: number;
  loadingSnapshot: boolean;
  snapshotLoadToken: number;
  liveQueueLoadToken: number;
  bufferedDeltas: OrcaBoardDeltaResponse[];
  needsFullReset: boolean;
  resetReason: OrcaBoardResetReason | null;
}

export type OrcaBoardEventAction =
  | 'ignore'
  | 'reload_snapshot'
  | 'sync_delta'
  | 'refresh_live_queue'
  | 'clear_disabled';

let nextBoardLoadToken = 0;

function allocateBoardLoadToken(current: number): number {
  nextBoardLoadToken = Math.max(nextBoardLoadToken, current) + 1;
  return nextBoardLoadToken;
}

function samePageCursor(a: OrcaBoardPageCursor, b: OrcaBoardPageCursor): boolean {
  return a.createdAt === b.createdAt && a.id === b.id;
}

function compareBoardMessagesDesc(a: OrcaBoardMessageSummary, b: OrcaBoardMessageSummary): number {
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

function comparePageCursorAsc(a: OrcaBoardPageCursor, b: OrcaBoardPageCursor): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function isStrictlyOlderThanPageCursor(
  item: Pick<OrcaBoardMessageSummary, 'createdAt' | 'id'>,
  cursor: OrcaBoardPageCursor,
): boolean {
  return comparePageCursorAsc({ createdAt: item.createdAt, id: item.id }, cursor) < 0;
}

function sortOrderedIds(messagesById: Record<string, OrcaBoardMessageSummary>): string[] {
  return Object.values(messagesById)
    .sort(compareBoardMessagesDesc)
    .map((message) => message.id);
}

function linkPairKey(link: Pick<OrcaBoardLinkView, 'memberASessionId' | 'memberBSessionId'>): string {
  return link.memberASessionId <= link.memberBSessionId
    ? `${link.memberASessionId}::${link.memberBSessionId}`
    : `${link.memberBSessionId}::${link.memberASessionId}`;
}

function compareLinkFreshness(a: OrcaBoardLinkView, b: OrcaBoardLinkView): number {
  if (a.linkEpoch !== b.linkEpoch) return a.linkEpoch - b.linkEpoch;
  if (a.decisionSource !== b.decisionSource) {
    return a.decisionSource === 'user' ? 1 : -1;
  }
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  return 0;
}

function isIncomingLinksStale(
  currentLinks: readonly OrcaBoardLinkView[],
  incomingLinks: readonly OrcaBoardLinkView[],
): boolean {
  if (currentLinks.length === 0) return false;
  const incomingByPair = new Map<string, OrcaBoardLinkView>();
  for (const link of incomingLinks) {
    incomingByPair.set(linkPairKey(link), link);
  }
  for (const current of currentLinks) {
    const incoming = incomingByPair.get(linkPairKey(current));
    if (!incoming) return true;
    if (compareLinkFreshness(incoming, current) < 0) return true;
  }
  return false;
}

function selectFresherBoardLinks(
  currentLinks: OrcaBoardLinkView[],
  incomingLinks: OrcaBoardLinkView[] | null,
  currentCursor: OrcaBoardSyncCursor | null,
  incomingCursor: OrcaBoardSyncCursor,
): OrcaBoardLinkView[] {
  if (incomingLinks === null) return currentLinks;
  if (currentCursor && detectCursorMismatch(currentCursor, incomingCursor) === null) {
    if (incomingCursor.afterSeq < currentCursor.afterSeq) {
      return currentLinks;
    }
    if (
      incomingCursor.afterSeq === currentCursor.afterSeq
      && isIncomingLinksStale(currentLinks, incomingLinks)
    ) {
      return currentLinks;
    }
  }
  return [...incomingLinks];
}

function matchesScope(state: OrcaBoardClientState, cursor: OrcaBoardSyncCursor): boolean {
  if (
    cursor.accountScopeId !== state.accountScopeId
    || cursor.teamId !== state.teamId
    || cursor.callerSessionId !== state.callerSessionId
    || cursor.callerRole !== state.callerRole
  ) {
    return false;
  }
  if (state.channelKind !== undefined && (cursor.channelKind ?? null) !== state.channelKind) {
    return false;
  }
  return true;
}

function detectCursorMismatch(
  current: OrcaBoardSyncCursor,
  incoming: OrcaBoardSyncCursor,
): OrcaBoardResetReason | null {
  if (incoming.accountScopeId !== current.accountScopeId) return 'account_scope_changed';
  if (incoming.hostInstanceId !== current.hostInstanceId) return 'host_instance_changed';
  if (incoming.syncEpoch !== current.syncEpoch) return 'sync_epoch_changed';
  if (incoming.dbInstanceId !== current.dbInstanceId) return 'db_instance_changed';
  if (incoming.teamCreatedAt !== current.teamCreatedAt) return 'team_recreated';
  if (incoming.boardEpoch !== current.boardEpoch) return 'board_epoch_changed';
  if ((incoming.channelKind ?? null) !== (current.channelKind ?? null)) return 'channel_scope_changed';
  return null;
}

function resetStateCache(
  state: OrcaBoardClientState,
  resetReason: OrcaBoardResetReason,
): OrcaBoardClientState {
  return {
    ...state,
    teamStatus: null,
    cursor: null,
    messagesById: {},
    pendingOutOfWindowById: {},
    orderedMessageIds: [],
    links: [],
    liveQueue: null,
    nextBeforeCursor: null,
    hasMoreHistory: false,
    hasMoreDelta: false,
    totalAuthorizedCount: 0,
    loadingSnapshot: false,
    snapshotLoadToken: allocateBoardLoadToken(state.snapshotLoadToken),
    liveQueueLoadToken: allocateBoardLoadToken(state.liveQueueLoadToken),
    bufferedDeltas: [],
    needsFullReset: true,
    resetReason,
  };
}

function isLiveQueueEligibleStatus(status: OrcaBoardDeliveryStatus): boolean {
  return status === 'pending' || status === 'queued' || status === 'uncertain';
}

function pruneSettledLiveQueue(
  liveQueue: OrcaBoardLiveQueueOverlay | null,
  changes: readonly OrcaBoardMessageSummary[],
): OrcaBoardLiveQueueOverlay | null {
  if (!liveQueue || changes.length === 0) return liveQueue;
  let mutated = false;
  let nextQueued: Record<string, OrcaBoardLiveQueueEntry> | null = null;
  for (const change of changes) {
    if (isLiveQueueEligibleStatus(change.deliveryStatus)) continue;
    if (change.id in liveQueue.queuedByMessageId) {
      if (!nextQueued) nextQueued = { ...liveQueue.queuedByMessageId };
      delete nextQueued[change.id];
      mutated = true;
    }
  }
  if (!mutated || !nextQueued) return liveQueue;
  return { ...liveQueue, queuedByMessageId: nextQueued };
}

function pruneLiveQueueAgainstMessages(
  liveQueue: OrcaBoardLiveQueueOverlay | null,
  messagesById: Record<string, OrcaBoardMessageSummary>,
): OrcaBoardLiveQueueOverlay | null {
  if (!liveQueue) return null;
  let mutated = false;
  let nextQueued: Record<string, OrcaBoardLiveQueueEntry> | null = null;
  for (const msgId of Object.keys(liveQueue.queuedByMessageId)) {
    const known = messagesById[msgId];
    if (known && !isLiveQueueEligibleStatus(known.deliveryStatus)) {
      if (!nextQueued) nextQueued = { ...liveQueue.queuedByMessageId };
      delete nextQueued[msgId];
      mutated = true;
    }
  }
  if (!mutated || !nextQueued) return liveQueue;
  return { ...liveQueue, queuedByMessageId: nextQueued };
}

function liveQueueMatchesIdentity(
  overlay: OrcaBoardLiveQueueOverlay,
  target: { accountScopeId: string; hostInstanceId: string; syncEpoch: number; teamId: string },
): boolean {
  return (
    overlay.accountScopeId === target.accountScopeId
    && overlay.hostInstanceId === target.hostInstanceId
    && overlay.syncEpoch === target.syncEpoch
    && overlay.teamId === target.teamId
  );
}

function isIncomingOverlayStale(
  existing: OrcaBoardLiveQueueOverlay,
  incoming: OrcaBoardLiveQueueOverlay,
): boolean {
  if (!liveQueueMatchesIdentity(existing, incoming)) return false;
  return incoming.liveQueueSeq < existing.liveQueueSeq;
}

function selectFresherLiveQueue(
  existing: OrcaBoardLiveQueueOverlay | null,
  incoming: OrcaBoardLiveQueueOverlay | undefined,
  cursor: OrcaBoardSyncCursor,
  messagesById: Record<string, OrcaBoardMessageSummary>,
): OrcaBoardLiveQueueOverlay | null {
  const existingMatches = existing !== null && liveQueueMatchesIdentity(existing, cursor);
  const incomingMatches = incoming !== undefined && liveQueueMatchesIdentity(incoming, cursor);
  if (incomingMatches && incoming) {
    if (existingMatches && existing && isIncomingOverlayStale(existing, incoming)) {
      return pruneLiveQueueAgainstMessages(existing, messagesById);
    }
    return pruneLiveQueueAgainstMessages(incoming, messagesById);
  }
  if (existingMatches && existing) {
    return pruneLiveQueueAgainstMessages(existing, messagesById);
  }
  return null;
}

export function createEmptyOrcaBoardState(scope: OrcaBoardClientScope): OrcaBoardClientState {
  return {
    accountScopeId: scope.accountScopeId,
    teamId: scope.teamId,
    callerSessionId: scope.callerSessionId,
    callerRole: scope.callerRole,
    ...(scope.channelKind !== undefined ? { channelKind: scope.channelKind } : {}),
    teamStatus: null,
    cursor: null,
    messagesById: {},
    pendingOutOfWindowById: {},
    orderedMessageIds: [],
    links: [],
    liveQueue: null,
    nextBeforeCursor: null,
    hasMoreHistory: false,
    hasMoreDelta: false,
    totalAuthorizedCount: 0,
    loadingSnapshot: false,
    snapshotLoadToken: 0,
    liveQueueLoadToken: 0,
    bufferedDeltas: [],
    needsFullReset: false,
    resetReason: null,
  };
}

export function beginBoardSnapshotLoad(
  state: OrcaBoardClientState,
): { state: OrcaBoardClientState; loadToken: number } {
  const loadToken = allocateBoardLoadToken(state.snapshotLoadToken);
  return {
    loadToken,
    state: {
      ...state,
      loadingSnapshot: true,
      snapshotLoadToken: loadToken,
      bufferedDeltas: [],
    },
  };
}

export function beginBoardLiveQueueLoad(
  state: OrcaBoardClientState,
): { state: OrcaBoardClientState; liveQueueToken: number } {
  const liveQueueToken = allocateBoardLoadToken(state.liveQueueLoadToken);
  return {
    liveQueueToken,
    state: {
      ...state,
      liveQueueLoadToken: liveQueueToken,
    },
  };
}

export function applyBoardDelta(
  state: OrcaBoardClientState,
  delta: OrcaBoardDeltaResponse,
  options?: { loadToken?: number },
): OrcaBoardClientState {
  if (options?.loadToken !== undefined && options.loadToken !== state.snapshotLoadToken) {
    return state;
  }
  if (!matchesScope(state, delta.cursor)) {
    if (delta.cursor.accountScopeId !== state.accountScopeId) {
      return resetStateCache(state, 'account_scope_changed');
    }
    if (
      !state.loadingSnapshot
      && delta.resetRequired === true
      && delta.resetReason === 'channel_scope_changed'
      && delta.cursor.teamId === state.teamId
      && delta.cursor.callerSessionId === state.callerSessionId
      && delta.cursor.callerRole === state.callerRole
      && state.channelKind !== undefined
      && (delta.cursor.channelKind ?? null) !== state.channelKind
    ) {
      return resetStateCache(state, 'channel_scope_changed');
    }
    return state;
  }
  if (state.loadingSnapshot) {
    return {
      ...state,
      bufferedDeltas: [...state.bufferedDeltas, delta],
    };
  }
  if (state.needsFullReset) {
    return state;
  }
  if (delta.resetRequired) {
    return resetStateCache(state, delta.resetReason ?? 'board_epoch_changed');
  }
  if (!state.cursor) {
    return resetStateCache(state, 'cursor_out_of_range');
  }
  if ((delta.cursor.channelKind ?? null) !== (state.cursor.channelKind ?? null)) {
    return state;
  }
  const mismatch = detectCursorMismatch(state.cursor, delta.cursor);
  if (mismatch) {
    return resetStateCache(state, mismatch);
  }
  if (delta.cursor.afterSeq < state.cursor.afterSeq) {
    const hasNewerRow = delta.changes.some((item) => item.changeSeq > state.cursor!.afterSeq);
    if (!hasNewerRow) {
      return state;
    }
  }
  const nextMessagesById: Record<string, OrcaBoardMessageSummary> = { ...state.messagesById };
  let nextPendingOutOfWindowById: Record<string, OrcaBoardMessageSummary> | null = null;
  let messagesMutated = false;
  for (const item of delta.changes) {
    const existing = nextMessagesById[item.id];
    if (existing) {
      if (item.changeSeq >= existing.changeSeq) {
        nextMessagesById[item.id] = item;
        messagesMutated = true;
      }
      continue;
    }
    if (
      state.hasMoreHistory
      && state.nextBeforeCursor
      && isStrictlyOlderThanPageCursor(item, state.nextBeforeCursor)
    ) {
      const prevPending = (nextPendingOutOfWindowById ?? state.pendingOutOfWindowById)[item.id];
      if (!prevPending || item.changeSeq >= prevPending.changeSeq) {
        if (!nextPendingOutOfWindowById) {
          nextPendingOutOfWindowById = { ...state.pendingOutOfWindowById };
        }
        nextPendingOutOfWindowById[item.id] = item;
      }
      continue;
    }
    nextMessagesById[item.id] = item;
    messagesMutated = true;
    if (item.id in (nextPendingOutOfWindowById ?? state.pendingOutOfWindowById)) {
      if (!nextPendingOutOfWindowById) {
        nextPendingOutOfWindowById = { ...state.pendingOutOfWindowById };
      }
      delete nextPendingOutOfWindowById[item.id];
    }
  }
  const nextCursor: OrcaBoardSyncCursor = {
    ...delta.cursor,
    afterSeq: Math.max(state.cursor.afterSeq, delta.cursor.afterSeq),
  };
  return {
    ...state,
    teamStatus: delta.teamStatus,
    cursor: nextCursor,
    messagesById: nextMessagesById,
    pendingOutOfWindowById: nextPendingOutOfWindowById ?? state.pendingOutOfWindowById,
    orderedMessageIds: messagesMutated ? sortOrderedIds(nextMessagesById) : state.orderedMessageIds,
    links: selectFresherBoardLinks(state.links, delta.links, state.cursor, delta.cursor),
    liveQueue: pruneSettledLiveQueue(state.liveQueue, delta.changes),
    hasMoreDelta: delta.hasMore,
    totalAuthorizedCount: delta.totalAuthorizedCount,
    needsFullReset: false,
    resetReason: null,
  };
}

function shouldSkipStaleBufferedDelta(
  loadedCursor: OrcaBoardSyncCursor,
  buffered: OrcaBoardDeltaResponse,
): boolean {
  if (buffered.cursor.accountScopeId !== loadedCursor.accountScopeId) return false;
  if (
    buffered.cursor.hostInstanceId !== loadedCursor.hostInstanceId
    || buffered.cursor.dbInstanceId !== loadedCursor.dbInstanceId
    || buffered.cursor.teamCreatedAt !== loadedCursor.teamCreatedAt
    || (buffered.cursor.channelKind ?? null) !== (loadedCursor.channelKind ?? null)
  ) {
    return true;
  }
  if (buffered.cursor.syncEpoch < loadedCursor.syncEpoch) return true;
  if (buffered.cursor.boardEpoch < loadedCursor.boardEpoch) return true;
  if (
    buffered.resetRequired
    && buffered.cursor.syncEpoch === loadedCursor.syncEpoch
    && buffered.cursor.boardEpoch === loadedCursor.boardEpoch
  ) {
    return true;
  }
  return false;
}

export function applyBoardSnapshot(
  state: OrcaBoardClientState,
  snapshot: OrcaBoardSnapshotResponse,
  options?: { loadToken?: number; appendPage?: boolean; expectedBeforeCursor?: OrcaBoardPageCursor | null },
): OrcaBoardClientState {
  if (options?.loadToken !== undefined && options.loadToken !== state.snapshotLoadToken) {
    return state;
  }
  if (!matchesScope(state, snapshot.cursor)) {
    return state;
  }
  if (options?.appendPage) {
    if (state.needsFullReset || state.loadingSnapshot) {
      return state;
    }
    if (!state.cursor) {
      return resetStateCache(state, 'cursor_out_of_range');
    }
    if ((snapshot.cursor.channelKind ?? null) !== (state.cursor.channelKind ?? null)) {
      return state;
    }
    const mismatch = detectCursorMismatch(state.cursor, snapshot.cursor);
    if (mismatch) {
      return resetStateCache(state, mismatch);
    }
    const originCursor =
      options.expectedBeforeCursor !== undefined
        ? options.expectedBeforeCursor
        : snapshot.requestedBeforeCursor;
    if (originCursor !== undefined) {
      if (!state.hasMoreHistory || !state.nextBeforeCursor) {
        return state;
      }
      if (!originCursor || !samePageCursor(originCursor, state.nextBeforeCursor)) {
        return state;
      }
    }
    const nextMessagesById: Record<string, OrcaBoardMessageSummary> = { ...state.messagesById };
    const nextPendingOutOfWindowById: Record<string, OrcaBoardMessageSummary> = {
      ...state.pendingOutOfWindowById,
    };
    for (const item of snapshot.messages) {
      const pending = nextPendingOutOfWindowById[item.id];
      const chosen = pending && pending.changeSeq >= item.changeSeq ? pending : item;
      if (pending) {
        delete nextPendingOutOfWindowById[item.id];
      }
      const existing = nextMessagesById[item.id];
      if (!existing || chosen.changeSeq > existing.changeSeq) {
        nextMessagesById[item.id] = chosen;
      }
    }
    let nextBeforeCursor = state.nextBeforeCursor;
    let hasMoreHistory = state.hasMoreHistory;
    const explicitBottomReached = !state.hasMoreHistory && state.nextBeforeCursor === null;
    if (!explicitBottomReached) {
      if (!snapshot.hasMore) {
        const lastMsg = snapshot.messages.at(-1);
        const reachedFrontier =
          state.nextBeforeCursor === null
          || !lastMsg
          || comparePageCursorAsc({ createdAt: lastMsg.createdAt, id: lastMsg.id }, state.nextBeforeCursor) <= 0;
        if (reachedFrontier) {
          hasMoreHistory = false;
          nextBeforeCursor = null;
        }
      } else if (snapshot.nextBeforeCursor) {
        if (!state.nextBeforeCursor || comparePageCursorAsc(snapshot.nextBeforeCursor, state.nextBeforeCursor) < 0) {
          nextBeforeCursor = snapshot.nextBeforeCursor;
          hasMoreHistory = true;
        }
      }
    }
    for (const [pendingId, pendingItem] of Object.entries(nextPendingOutOfWindowById)) {
      if (
        !hasMoreHistory
        || !nextBeforeCursor
        || !isStrictlyOlderThanPageCursor(pendingItem, nextBeforeCursor)
      ) {
        const existing = nextMessagesById[pendingId];
        if (!existing || pendingItem.changeSeq >= existing.changeSeq) {
          nextMessagesById[pendingId] = pendingItem;
        }
        delete nextPendingOutOfWindowById[pendingId];
      }
    }
    const nextLiveQueue = selectFresherLiveQueue(
      state.liveQueue,
      snapshot.liveQueue,
      state.cursor,
      nextMessagesById,
    );
    return {
      ...state,
      teamStatus: snapshot.teamStatus,
      cursor: state.cursor,
      messagesById: nextMessagesById,
      pendingOutOfWindowById: nextPendingOutOfWindowById,
      orderedMessageIds: sortOrderedIds(nextMessagesById),
      liveQueue: nextLiveQueue,
      nextBeforeCursor,
      hasMoreHistory,
      hasMoreDelta: state.hasMoreDelta || snapshot.cursor.afterSeq > state.cursor.afterSeq,
      totalAuthorizedCount: snapshot.totalAuthorizedCount,
    };
  }
  if (options?.loadToken === undefined) {
    if (state.needsFullReset && !state.loadingSnapshot) {
      return state;
    }
    if (
      !state.loadingSnapshot
      && state.cursor
      && (snapshot.cursor.channelKind ?? null) !== (state.cursor.channelKind ?? null)
    ) {
      return state;
    }
    if (
      !state.loadingSnapshot
      && state.cursor
      && detectCursorMismatch(state.cursor, snapshot.cursor) === null
      && snapshot.cursor.afterSeq < state.cursor.afterSeq
    ) {
      return state;
    }
  }
  const messagesById: Record<string, OrcaBoardMessageSummary> = {};
  for (const item of snapshot.messages) {
    messagesById[item.id] = item;
  }
  const preservedLiveQueue = selectFresherLiveQueue(
    state.liveQueue,
    snapshot.liveQueue,
    snapshot.cursor,
    messagesById,
  );
  const nextLinks =
    options?.loadToken === undefined
    && !state.loadingSnapshot
    && state.cursor
    && detectCursorMismatch(state.cursor, snapshot.cursor) === null
      ? selectFresherBoardLinks(state.links, snapshot.links, state.cursor, snapshot.cursor)
      : [...snapshot.links];
  let nextState: OrcaBoardClientState = {
    ...state,
    teamStatus: snapshot.teamStatus,
    cursor: snapshot.cursor,
    messagesById,
    pendingOutOfWindowById: {},
    orderedMessageIds: sortOrderedIds(messagesById),
    links: nextLinks,
    liveQueue: preservedLiveQueue,
    nextBeforeCursor: snapshot.nextBeforeCursor,
    hasMoreHistory: snapshot.hasMore,
    hasMoreDelta: false,
    totalAuthorizedCount: snapshot.totalAuthorizedCount,
    loadingSnapshot: false,
    bufferedDeltas: [],
    needsFullReset: false,
    resetReason: null,
  };
  for (const buffered of state.bufferedDeltas) {
    if (shouldSkipStaleBufferedDelta(snapshot.cursor, buffered)) {
      continue;
    }
    nextState = applyBoardDelta(nextState, buffered);
    if (nextState.needsFullReset) break;
  }
  return nextState;
}

export function applyBoardLiveQueueOverlay(
  state: OrcaBoardClientState,
  overlay: OrcaBoardLiveQueueOverlay,
  options?: { liveQueueToken?: number },
): OrcaBoardClientState {
  if (overlay.accountScopeId !== state.accountScopeId || overlay.teamId !== state.teamId) {
    return state;
  }
  if (state.needsFullReset) {
    return state;
  }
  if (!state.cursor && !state.loadingSnapshot) {
    return state;
  }
  if (options?.liveQueueToken !== undefined && options.liveQueueToken !== state.liveQueueLoadToken) {
    return state;
  }
  if (state.cursor) {
    if (overlay.hostInstanceId !== state.cursor.hostInstanceId) {
      return resetStateCache(state, 'host_instance_changed');
    }
    if (overlay.syncEpoch !== state.cursor.syncEpoch) {
      return resetStateCache(state, 'sync_epoch_changed');
    }
  }
  if (state.liveQueue && isIncomingOverlayStale(state.liveQueue, overlay)) {
    return state;
  }
  return {
    ...state,
    liveQueue: pruneLiveQueueAgainstMessages(overlay, state.messagesById),
  };
}

export function clearBoardStateForFailure(
  state: OrcaBoardClientState,
  errorCode: string,
): OrcaBoardClientState {
  if (errorCode === 'TEAM_NOT_FOUND') return resetStateCache(state, 'team_deleted');
  if (errorCode === 'FEATURE_DISABLED' || errorCode === 'PEER_COLLAB_DISABLED') {
    return resetStateCache(state, 'feature_disabled');
  }
  if (errorCode === 'NOT_AUTHORIZED') return resetStateCache(state, 'unauthorized');
  if (errorCode === 'OWNER_CHANGED') return resetStateCache(state, 'account_scope_changed');
  return state;
}

export function decideBoardEventAction(
  state: OrcaBoardClientState,
  event: OrcaBoardChangeEvent,
): OrcaBoardEventAction {
  if (event.kind === 'disabled') return 'clear_disabled';
  if (event.kind === 'enabled') return 'reload_snapshot';
  if (state.needsFullReset && state.resetReason === 'feature_disabled') return 'ignore';
  if (event.teamId !== null && event.teamId !== state.teamId) return 'ignore';
  if (!state.cursor) return 'reload_snapshot';
  if (
    event.hostInstanceId !== state.cursor.hostInstanceId
    || event.syncEpoch !== state.cursor.syncEpoch
  ) {
    return 'reload_snapshot';
  }
  if (event.kind === 'team_reset') return 'reload_snapshot';
  if (event.boardEpoch !== undefined && event.boardEpoch !== null && event.boardEpoch !== state.cursor.boardEpoch) {
    return 'reload_snapshot';
  }
  if (event.kind === 'queue_changed') return 'refresh_live_queue';
  if (event.kind === 'links_changed') return 'sync_delta';
  if (
    event.latestSeq !== undefined
    && event.latestSeq !== null
    && event.latestSeq <= state.cursor.afterSeq
  ) {
    return 'ignore';
  }
  return 'sync_delta';
}
