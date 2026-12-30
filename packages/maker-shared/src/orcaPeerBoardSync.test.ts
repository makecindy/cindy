import { describe, expect, it } from 'vitest';
import {
  applyBoardDelta,
  applyBoardLiveQueueOverlay,
  applyBoardSnapshot,
  beginBoardLiveQueueLoad,
  beginBoardSnapshotLoad,
  clearBoardStateForFailure,
  createEmptyOrcaBoardState,
  decideBoardEventAction,
  type OrcaBoardChangeEvent,
  type OrcaBoardDeltaResponse,
  type OrcaBoardLiveQueueOverlay,
  type OrcaBoardMessageSummary,
  type OrcaBoardSnapshotResponse,
  type OrcaBoardSyncCursor,
} from './orcaPeerBoardSync.js';

function makeCursor(overrides: Partial<OrcaBoardSyncCursor> = {}): OrcaBoardSyncCursor {
  return {
    accountScopeId: 'owner-a',
    hostInstanceId: 'host-1',
    dbInstanceId: 'db-1',
    syncEpoch: 1,
    teamId: 'team-1',
    teamCreatedAt: 1000,
    callerSessionId: 'lead-1',
    callerRole: 'lead',
    channelKind: null,
    boardEpoch: 1,
    afterSeq: 10,
    ...overrides,
  };
}

function makeMsg(id: string, changeSeq: number, overrides: Partial<OrcaBoardMessageSummary> = {}): OrcaBoardMessageSummary {
  return {
    id,
    teamId: 'team-1',
    senderSessionId: 'w-1',
    recipientSessionId: 'w-2',
    requestId: `req-${id}`,
    channelKind: 'peer',
    linkEpoch: 1,
    messageKind: 'request',
    expectsReply: true,
    replyToMessageIds: [],
    correctsMessageId: null,
    adoptedMessageIds: [],
    assignmentId: null,
    summary: `summary-${id}`,
    bodyTruncated: false,
    deliveryMode: 'queue',
    deliveryStatus: 'queued',
    mergedIntoMessageId: null,
    errorCode: null,
    errorMessage: null,
    voidNotifiedAt: null,
    revision: 1,
    changeSeq,
    createdAt: 1000 + changeSeq,
    updatedAt: 1000 + changeSeq,
    reviewNotices: null,
    ...overrides,
  };
}

function makeSnapshot(
  messages: OrcaBoardMessageSummary[],
  cursorOverrides: Partial<OrcaBoardSyncCursor> = {},
  extra: Partial<OrcaBoardSnapshotResponse> = {},
): OrcaBoardSnapshotResponse {
  return {
    ok: true,
    cursor: makeCursor(cursorOverrides),
    teamStatus: 'active',
    messages,
    links: [],
    nextBeforeCursor: messages.length ? { createdAt: messages.at(-1)!.createdAt, id: messages.at(-1)!.id } : null,
    hasMore: false,
    totalAuthorizedCount: messages.length,
    ...extra,
  };
}

function makeDelta(
  changes: OrcaBoardMessageSummary[],
  cursorOverrides: Partial<OrcaBoardSyncCursor> = {},
  extra: Partial<OrcaBoardDeltaResponse> = {},
): OrcaBoardDeltaResponse {
  return {
    ok: true,
    resetRequired: false,
    cursor: makeCursor(cursorOverrides),
    teamStatus: 'active',
    changes,
    links: null,
    hasMore: false,
    totalAuthorizedCount: changes.length,
    ...extra,
  };
}

describe('orcaPeerBoardSync client state machine', () => {
  const scope = {
    accountScopeId: 'owner-a',
    teamId: 'team-1',
    callerSessionId: 'lead-1',
    callerRole: 'lead' as const,
  };

  it('buffers deltas during snapshot load, drops stale load tokens, and applies buffered deltas in order', () => {
    const empty = createEmptyOrcaBoardState(scope);
    const load1 = beginBoardSnapshotLoad(empty);
    const load2 = beginBoardSnapshotLoad(load1.state);
    const m1 = makeMsg('m1', 1, { createdAt: 100, deliveryStatus: 'queued' });
    const m1Accepted = makeMsg('m1', 2, { createdAt: 100, deliveryStatus: 'accepted' });
    const m2 = makeMsg('m2', 3, { createdAt: 200, deliveryStatus: 'accepted' });

    const withBuffered = applyBoardDelta(load2.state, makeDelta([m1Accepted, m2], { afterSeq: 3 }));
    expect(withBuffered.bufferedDeltas).toHaveLength(1);
    expect(withBuffered.orderedMessageIds).toEqual([]);

    const ignoredStale = applyBoardSnapshot(withBuffered, makeSnapshot([m1], { afterSeq: 1 }), {
      loadToken: load1.loadToken,
    });
    expect(ignoredStale.loadingSnapshot).toBe(true);
    expect(ignoredStale.orderedMessageIds).toEqual([]);

    const overlay: OrcaBoardLiveQueueOverlay = {
      teamId: 'team-1',
      accountScopeId: 'owner-a',
      hostInstanceId: 'host-1',
      syncEpoch: 1,
      liveQueueSeq: 1,
      recipientBusyBySession: { 'w-2': true },
      queuePausedBySession: { 'w-2': false },
      queueRestoredBySession: { 'w-2': true },
      queuedByMessageId: {
        m1: {
          messageId: 'm1',
          recipientSessionId: 'w-2',
          senderSessionId: 'w-1',
          position: 0,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: false,
          consuming: false,
          editable: true,
          cancellable: true,
          mergeable: true,
        },
      },
      queuedReviewNoticesByClientId: {},
      updatedAt: 500,
    };
    const loaded = applyBoardSnapshot(
      withBuffered,
      makeSnapshot([m1], { afterSeq: 1 }, { liveQueue: overlay }),
      { loadToken: load2.loadToken },
    );
    expect(loaded.loadingSnapshot).toBe(false);
    expect(loaded.bufferedDeltas).toEqual([]);
    expect(loaded.cursor?.afterSeq).toBe(3);
    expect(loaded.orderedMessageIds).toEqual(['m2', 'm1']);
    expect(loaded.messagesById.m1?.deliveryStatus).toBe('accepted');
    expect(loaded.liveQueue?.queuedByMessageId.m1).toBeUndefined();
  });

  it('appends history pages without downgrading fresher changeSeq rows and ignores out-of-order stale deltas', () => {
    const mFresh = makeMsg('m-old', 8, { createdAt: 100, deliveryStatus: 'accepted', summary: 'fresh' });
    const mNew = makeMsg('m-new', 10, { createdAt: 200, deliveryStatus: 'queued' });
    const base = applyBoardSnapshot(createEmptyOrcaBoardState(scope), makeSnapshot([mNew, mFresh], { afterSeq: 10 }));

    const staleDelta = applyBoardDelta(
      base,
      makeDelta([makeMsg('m-old', 5, { createdAt: 100, deliveryStatus: 'queued', summary: 'stale' })], { afterSeq: 5 }),
    );
    expect(staleDelta.messagesById['m-old']?.summary).toBe('fresh');
    expect(staleDelta.cursor?.afterSeq).toBe(10);

    const olderPage = makeSnapshot(
      [
        makeMsg('m-old', 4, { createdAt: 100, deliveryStatus: 'pending', summary: 'page-stale' }),
        makeMsg('m-older', 2, { createdAt: 50, deliveryStatus: 'accepted' }),
      ],
      { afterSeq: 9 },
      { hasMore: true, nextBeforeCursor: { createdAt: 50, id: 'm-older' } },
    );
    const appended = applyBoardSnapshot(base, olderPage, { appendPage: true });
    expect(appended.messagesById['m-old']?.summary).toBe('fresh');
    expect(appended.orderedMessageIds).toEqual(['m-new', 'm-old', 'm-older']);
    expect(appended.hasMoreHistory).toBe(true);
    expect(appended.cursor?.afterSeq).toBe(10);
  });

  it('resets cache cleanly on every cursor identity mismatch, explicit resetRequired, overlay mismatch, and terminal failure', () => {
    const base = applyBoardSnapshot(
      createEmptyOrcaBoardState(scope),
      makeSnapshot([makeMsg('m1', 10)], { afterSeq: 10 }),
    );
    const mismatchCases: Array<[Partial<OrcaBoardSyncCursor>, string]> = [
      [{ accountScopeId: 'owner-b' }, 'account_scope_changed'],
      [{ hostInstanceId: 'host-2' }, 'host_instance_changed'],
      [{ syncEpoch: 2 }, 'sync_epoch_changed'],
      [{ dbInstanceId: 'db-restored' }, 'db_instance_changed'],
      [{ teamCreatedAt: 9999 }, 'team_recreated'],
      [{ boardEpoch: 2 }, 'board_epoch_changed'],
    ];
    for (const [override, expectedReason] of mismatchCases) {
      const next = applyBoardDelta(base, makeDelta([], override));
      expect(next.needsFullReset).toBe(true);
      expect(next.resetReason).toBe(expectedReason);
      expect(next.cursor).toBeNull();
      expect(next.orderedMessageIds).toEqual([]);
    }

    const explicitReset = applyBoardDelta(
      base,
      makeDelta([], {}, { resetRequired: true, resetReason: 'cursor_out_of_range' }),
    );
    expect(explicitReset.needsFullReset).toBe(true);
    expect(explicitReset.resetReason).toBe('cursor_out_of_range');

    const overlayHostSwitch = applyBoardLiveQueueOverlay(base, {
      teamId: 'team-1',
      accountScopeId: 'owner-a',
      hostInstanceId: 'host-other',
      syncEpoch: 1,
      liveQueueSeq: 2,
      recipientBusyBySession: {},
      queuePausedBySession: {},
      queueRestoredBySession: {},
      queuedByMessageId: {},
      queuedReviewNoticesByClientId: {},
      updatedAt: 999,
    });
    expect(overlayHostSwitch.needsFullReset).toBe(true);
    expect(overlayHostSwitch.resetReason).toBe('host_instance_changed');

    const overlayEpochSwitch = applyBoardLiveQueueOverlay(base, {
      teamId: 'team-1',
      accountScopeId: 'owner-a',
      hostInstanceId: 'host-1',
      syncEpoch: 2,
      liveQueueSeq: 3,
      recipientBusyBySession: {},
      queuePausedBySession: {},
      queueRestoredBySession: {},
      queuedByMessageId: {},
      queuedReviewNoticesByClientId: {},
      updatedAt: 999,
    });
    expect(overlayEpochSwitch.needsFullReset).toBe(true);
    expect(overlayEpochSwitch.resetReason).toBe('sync_epoch_changed');

    expect(clearBoardStateForFailure(base, 'TEAM_NOT_FOUND').resetReason).toBe('team_deleted');
    expect(clearBoardStateForFailure(base, 'FEATURE_DISABLED').resetReason).toBe('feature_disabled');
    expect(clearBoardStateForFailure(base, 'PEER_COLLAB_DISABLED').resetReason).toBe('feature_disabled');
    expect(clearBoardStateForFailure(base, 'NOT_AUTHORIZED').resetReason).toBe('unauthorized');
    expect(clearBoardStateForFailure(base, 'OWNER_CHANGED').resetReason).toBe('account_scope_changed');
  });

  it('classifies all board change events accurately across scopes, epochs, and seq deduplication', () => {
    const base = applyBoardSnapshot(
      createEmptyOrcaBoardState(scope),
      makeSnapshot([makeMsg('m1', 10)], { afterSeq: 10 }),
    );
    const ev = (overrides: Partial<OrcaBoardChangeEvent>): OrcaBoardChangeEvent => ({
      kind: 'message_changed',
      teamId: 'team-1',
      hostInstanceId: 'host-1',
      syncEpoch: 1,
      boardEpoch: 1,
      latestSeq: 11,
      emittedAt: 2000,
      ...overrides,
    });
    expect(decideBoardEventAction(base, ev({ kind: 'disabled', teamId: null }))).toBe('clear_disabled');
    expect(decideBoardEventAction(base, ev({ kind: 'enabled', teamId: null, syncEpoch: 2 }))).toBe('reload_snapshot');
    expect(decideBoardEventAction(base, ev({ teamId: 'team-other' }))).toBe('ignore');
    expect(decideBoardEventAction(base, ev({ hostInstanceId: 'host-2' }))).toBe('reload_snapshot');
    expect(decideBoardEventAction(base, ev({ syncEpoch: 2 }))).toBe('reload_snapshot');
    expect(decideBoardEventAction(base, ev({ kind: 'team_reset' }))).toBe('reload_snapshot');
    expect(decideBoardEventAction(base, ev({ boardEpoch: 2 }))).toBe('reload_snapshot');
    expect(decideBoardEventAction(base, ev({ kind: 'queue_changed', latestSeq: null }))).toBe('refresh_live_queue');
    expect(decideBoardEventAction(base, ev({ kind: 'links_changed', latestSeq: null }))).toBe('sync_delta');
    expect(decideBoardEventAction(base, ev({ latestSeq: 10 }))).toBe('ignore');
    expect(decideBoardEventAction(base, ev({ latestSeq: 11 }))).toBe('sync_delta');
    expect(decideBoardEventAction(createEmptyOrcaBoardState(scope), ev({}))).toBe('reload_snapshot');
    const disabled = clearBoardStateForFailure(base, 'FEATURE_DISABLED');
    expect(decideBoardEventAction(disabled, ev({ kind: 'message_changed', latestSeq: 12 }))).toBe('ignore');
    expect(decideBoardEventAction(disabled, ev({ kind: 'queue_changed', latestSeq: null }))).toBe('ignore');
    expect(decideBoardEventAction(disabled, ev({ kind: 'enabled', teamId: null, syncEpoch: 2 }))).toBe('reload_snapshot');
  });

  it('keeps contiguous delta watermark separate from history pagination across concurrent cancel/edit/late-receipt and out-of-order pages', () => {
    const p1Msg = makeMsg('m-p1', 100, { createdAt: 500, deliveryStatus: 'queued', summary: 'old-body' });
    const p2Msg = makeMsg('m-p2', 90, { createdAt: 400, deliveryStatus: 'accepted', summary: 'page2' });
    const p3Msg = makeMsg('m-p3', 80, { createdAt: 300, deliveryStatus: 'accepted', summary: 'page3' });

    const page1 = applyBoardSnapshot(
      createEmptyOrcaBoardState(scope),
      makeSnapshot([p1Msg], { afterSeq: 100 }, { hasMore: true, nextBeforeCursor: { createdAt: 500, id: 'm-p1' } }),
    );
    const page2Resp = makeSnapshot(
      [p2Msg],
      { afterSeq: 103 },
      { hasMore: true, nextBeforeCursor: { createdAt: 400, id: 'm-p2' } },
    );
    const afterPage2 = applyBoardSnapshot(page1, page2Resp, { appendPage: true });
    expect(afterPage2.cursor?.afterSeq).toBe(100);
    expect(afterPage2.hasMoreDelta).toBe(true);
    expect(
      decideBoardEventAction(afterPage2, {
        kind: 'message_changed',
        teamId: 'team-1',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        boardEpoch: 1,
        latestSeq: 101,
        emittedAt: 2000,
      }),
    ).toBe('sync_delta');

    const cancelledP1 = makeMsg('m-p1', 101, { createdAt: 500, deliveryStatus: 'cancelled', summary: '' });
    const editedP2 = makeMsg('m-p2', 102, { createdAt: 400, deliveryStatus: 'queued', summary: 'edited-p2' });
    const lateReceiptP3 = makeMsg('m-p3', 103, { createdAt: 300, deliveryStatus: 'accepted', updatedAt: 250, summary: 'late-ok' });
    const afterDelta = applyBoardDelta(afterPage2, makeDelta([cancelledP1, editedP2, lateReceiptP3], { afterSeq: 103 }));
    expect(afterDelta.cursor?.afterSeq).toBe(103);
    expect(afterDelta.orderedMessageIds).toEqual(['m-p1', 'm-p2']);
    expect(afterDelta.messagesById['m-p3']).toBeUndefined();
    expect(afterDelta.pendingOutOfWindowById['m-p3']?.deliveryStatus).toBe('accepted');
    expect(afterDelta.messagesById['m-p1']?.deliveryStatus).toBe('cancelled');
    expect(afterDelta.messagesById['m-p1']?.summary).toBe('');
    expect(afterDelta.messagesById['m-p2']?.summary).toBe('edited-p2');

    const page3Resp = makeSnapshot(
      [makeMsg('m-p3', 80, { createdAt: 300, deliveryStatus: 'queued', summary: 'stale-p3' })],
      { afterSeq: 103 },
      { hasMore: false, nextBeforeCursor: null },
    );
    const afterPage3 = applyBoardSnapshot(afterDelta, page3Resp, { appendPage: true });
    expect(afterPage3.hasMoreHistory).toBe(false);
    expect(afterPage3.nextBeforeCursor).toBeNull();
    expect(afterPage3.pendingOutOfWindowById['m-p3']).toBeUndefined();
    expect(afterPage3.messagesById['m-p3']?.deliveryStatus).toBe('accepted');
    expect(afterPage3.messagesById['m-p3']?.summary).toBe('late-ok');

    const latePage2Replay = applyBoardSnapshot(afterPage3, page2Resp, { appendPage: true });
    expect(latePage2Replay.hasMoreHistory).toBe(false);
    expect(latePage2Replay.nextBeforeCursor).toBeNull();
    expect(latePage2Replay.messagesById['m-p2']?.summary).toBe('edited-p2');
    expect(latePage2Replay.cursor?.afterSeq).toBe(103);
  });

  it('invalidates in-flight snapshot, page, delta, and liveQueue responses on clear/reset and accepts fresh reload positive control', () => {
    const m1 = makeMsg('m1', 10, { createdAt: 200, deliveryStatus: 'queued' });
    const snap1 = makeSnapshot([m1], { afterSeq: 10 });
    const load1 = beginBoardSnapshotLoad(createEmptyOrcaBoardState(scope));
    const cleared = clearBoardStateForFailure(load1.state, 'FEATURE_DISABLED');
    expect(cleared.snapshotLoadToken).toBeGreaterThan(load1.loadToken);
    expect(cleared.needsFullReset).toBe(true);
    expect(cleared.resetReason).toBe('feature_disabled');

    const staleTokenSnap = applyBoardSnapshot(cleared, snap1, { loadToken: load1.loadToken });
    expect(staleTokenSnap.orderedMessageIds).toEqual([]);
    expect(staleTokenSnap.needsFullReset).toBe(true);
    expect(staleTokenSnap.resetReason).toBe('feature_disabled');

    const staleUntokenizedSnap = applyBoardSnapshot(cleared, snap1);
    expect(staleUntokenizedSnap.orderedMessageIds).toEqual([]);
    expect(staleUntokenizedSnap.resetReason).toBe('feature_disabled');

    const staleAppend = applyBoardSnapshot(cleared, snap1, { appendPage: true });
    expect(staleAppend.orderedMessageIds).toEqual([]);
    expect(staleAppend.resetReason).toBe('feature_disabled');

    const staleDelta = applyBoardDelta(cleared, makeDelta([m1], { afterSeq: 10 }));
    expect(staleDelta.orderedMessageIds).toEqual([]);
    expect(staleDelta.resetReason).toBe('feature_disabled');

    const overlay: OrcaBoardLiveQueueOverlay = {
      teamId: 'team-1',
      accountScopeId: 'owner-a',
      hostInstanceId: 'host-1',
      syncEpoch: 1,
      liveQueueSeq: 5,
      recipientBusyBySession: { 'w-2': true },
      queuePausedBySession: { 'w-2': false },
      queueRestoredBySession: { 'w-2': true },
      queuedByMessageId: {},
      queuedReviewNoticesByClientId: {},
      updatedAt: 500,
    };
    const staleOverlay = applyBoardLiveQueueOverlay(cleared, overlay);
    expect(staleOverlay.liveQueue).toBeNull();
    expect(staleOverlay.resetReason).toBe('feature_disabled');

    const reload = beginBoardSnapshotLoad(cleared);
    const staleHostDeltaWhileLoading = applyBoardDelta(
      reload.state,
      makeDelta([m1], { hostInstanceId: 'host-old', afterSeq: 10 }),
    );
    const freshSnap = makeSnapshot([makeMsg('m2', 1, { createdAt: 300 })], { hostInstanceId: 'host-new', syncEpoch: 2, afterSeq: 1 });
    const reloaded = applyBoardSnapshot(staleHostDeltaWhileLoading, freshSnap, { loadToken: reload.loadToken });
    expect(reloaded.needsFullReset).toBe(false);
    expect(reloaded.resetReason).toBeNull();
    expect(reloaded.cursor?.hostInstanceId).toBe('host-new');
    expect(reloaded.orderedMessageIds).toEqual(['m2']);
  });

  it('replaces liveQueue whole-object monotonically via liveQueueSeq across same-ms, backwards-clock, snapshot races, and token resets', () => {
    const m1 = makeMsg('m1', 10, { createdAt: 200, deliveryStatus: 'queued' });
    const mkOverlay = (liveQueueSeq: number, updatedAt: number, busy: boolean, position: number, editable: boolean): OrcaBoardLiveQueueOverlay => ({
      teamId: 'team-1',
      accountScopeId: 'owner-a',
      hostInstanceId: 'host-1',
      syncEpoch: 1,
      liveQueueSeq,
      recipientBusyBySession: { 'w-1': busy },
      queuePausedBySession: { 'w-2': !editable },
      queueRestoredBySession: { 'w-2': true },
      queuedByMessageId: {
        m1: {
          messageId: 'm1',
          recipientSessionId: 'w-2',
          senderSessionId: 'w-1',
          position,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: !editable,
          consuming: false,
          editable,
          cancellable: editable,
          mergeable: editable,
        },
      },
      queuedReviewNoticesByClientId: {
        'orca-review:corr-1:lead': {
          clientId: 'orca-review:corr-1:lead',
          reportMessageId: 'rep-1',
          correctionId: 'corr-1',
          recipientRole: 'lead',
          targetSessionId: 'lead-1',
          position: 0,
          deliveryMode: 'queue',
          held: !editable,
          consuming: false,
        },
      },
      updatedAt,
    });
    const snapOverlay = mkOverlay(1, 1000, false, 0, true);
    const earlierSameMs = mkOverlay(2, 1000, false, 0, true);
    const newerBackwardsClock = mkOverlay(3, 995, true, 1, false);

    const snap1 = makeSnapshot([m1], { afterSeq: 10 }, { liveQueue: snapOverlay });
    const base = applyBoardSnapshot(createEmptyOrcaBoardState(scope), snap1);

    const afterNewer = applyBoardLiveQueueOverlay(base, newerBackwardsClock);
    expect(afterNewer.liveQueue?.recipientBusyBySession['w-1']).toBe(true);
    expect(afterNewer.liveQueue?.queuePausedBySession['w-2']).toBe(true);
    expect(afterNewer.liveQueue?.queueRestoredBySession['w-2']).toBe(true);
    expect(afterNewer.liveQueue?.queuedByMessageId.m1?.position).toBe(1);
    expect(afterNewer.liveQueue?.queuedByMessageId.m1?.held).toBe(true);
    expect(afterNewer.liveQueue?.queuedByMessageId.m1?.editable).toBe(false);
    expect(afterNewer.liveQueue?.queuedReviewNoticesByClientId['orca-review:corr-1:lead']?.held).toBe(true);

    const afterLateEarlier = applyBoardLiveQueueOverlay(afterNewer, earlierSameMs);
    expect(afterLateEarlier.liveQueue?.liveQueueSeq).toBe(3);
    expect(afterLateEarlier.liveQueue?.recipientBusyBySession['w-1']).toBe(true);
    expect(afterLateEarlier.liveQueue?.queuedByMessageId.m1?.position).toBe(1);
    expect(afterLateEarlier.liveQueue?.queuedByMessageId.m1?.editable).toBe(false);

    const loadRace = beginBoardSnapshotLoad(base);
    const withNewerDuringLoad = applyBoardLiveQueueOverlay(loadRace.state, newerBackwardsClock);
    const afterOldSnapshot = applyBoardSnapshot(withNewerDuringLoad, snap1, { loadToken: loadRace.loadToken });
    expect(afterOldSnapshot.liveQueue?.liveQueueSeq).toBe(3);
    expect(afterOldSnapshot.liveQueue?.recipientBusyBySession['w-1']).toBe(true);
    expect(afterOldSnapshot.liveQueue?.queuedByMessageId.m1?.editable).toBe(false);

    const lqReq1 = beginBoardLiveQueueLoad(afterOldSnapshot);
    const lqReq2 = beginBoardLiveQueueLoad(lqReq1.state);
    const newerOverlay4 = mkOverlay(4, 1000, false, 2, true);
    const ignoredByToken = applyBoardLiveQueueOverlay(lqReq2.state, newerOverlay4, { liveQueueToken: lqReq1.liveQueueToken });
    expect(ignoredByToken.liveQueue?.liveQueueSeq).toBe(3);
    const appliedByToken = applyBoardLiveQueueOverlay(lqReq2.state, newerOverlay4, { liveQueueToken: lqReq2.liveQueueToken });
    expect(appliedByToken.liveQueue?.liveQueueSeq).toBe(4);
    expect(appliedByToken.liveQueue?.queuedByMessageId.m1?.position).toBe(2);

    const afterCancel = applyBoardDelta(
      appliedByToken,
      makeDelta([makeMsg('m1', 11, { createdAt: 200, deliveryStatus: 'cancelled', summary: '' })], { afterSeq: 11 }),
    );
    expect(afterCancel.liveQueue?.queuedByMessageId.m1).toBeUndefined();
    const afterOverlay5WithStaleQueued = applyBoardLiveQueueOverlay(afterCancel, mkOverlay(5, 1001, false, 0, true));
    expect(afterOverlay5WithStaleQueued.liveQueue?.queuedByMessageId.m1).toBeUndefined();
  });

  it('buffers deltas strictly older than the loaded history frontier without creating timeline holes and merges them over stale later pages', () => {
    const m4 = makeMsg('m4', 4, { createdAt: 400, deliveryStatus: 'accepted' });
    const m3 = makeMsg('m3', 3, { createdAt: 300, deliveryStatus: 'accepted' });
    const page1 = applyBoardSnapshot(
      createEmptyOrcaBoardState(scope),
      makeSnapshot([m4, m3], { afterSeq: 4 }, { hasMore: true, nextBeforeCursor: { createdAt: 300, id: 'm3' } }),
    );

    const m5New = makeMsg('m5', 5, { createdAt: 500, deliveryStatus: 'queued' });
    const m1OldMutated = makeMsg('m1', 6, { createdAt: 100, deliveryStatus: 'cancelled', summary: '' });
    const afterDelta = applyBoardDelta(page1, makeDelta([m5New, m1OldMutated], { afterSeq: 6 }));
    expect(afterDelta.cursor?.afterSeq).toBe(6);
    expect(afterDelta.orderedMessageIds).toEqual(['m5', 'm4', 'm3']);
    expect(afterDelta.messagesById['m1']).toBeUndefined();
    expect(afterDelta.pendingOutOfWindowById['m1']?.deliveryStatus).toBe('cancelled');

    const page2 = makeSnapshot(
      [makeMsg('m2', 2, { createdAt: 200, deliveryStatus: 'accepted' })],
      { afterSeq: 6 },
      { hasMore: true, nextBeforeCursor: { createdAt: 200, id: 'm2' } },
    );
    const afterPage2 = applyBoardSnapshot(afterDelta, page2, { appendPage: true });
    expect(afterPage2.orderedMessageIds).toEqual(['m5', 'm4', 'm3', 'm2']);
    expect(afterPage2.messagesById['m1']).toBeUndefined();
    expect(afterPage2.pendingOutOfWindowById['m1']?.changeSeq).toBe(6);

    const page3Stale = makeSnapshot(
      [makeMsg('m1', 1, { createdAt: 100, deliveryStatus: 'queued', summary: 'stale-unloaded' })],
      { afterSeq: 6 },
      { hasMore: false, nextBeforeCursor: null },
    );
    const afterPage3 = applyBoardSnapshot(afterPage2, page3Stale, { appendPage: true });
    expect(afterPage3.orderedMessageIds).toEqual(['m5', 'm4', 'm3', 'm2', 'm1']);
    expect(afterPage3.messagesById['m1']?.deliveryStatus).toBe('cancelled');
    expect(afterPage3.messagesById['m1']?.summary).toBe('');
    expect(afterPage3.pendingOutOfWindowById).toEqual({});

    const cleared = clearBoardStateForFailure(afterDelta, 'FEATURE_DISABLED');
    expect(cleared.pendingOutOfWindowById).toEqual({});
  });

  it('ignores unsolicited cross-channel packets, prevents round-trip loadToken collisions, preserves server channel_scope_changed reset, and guards appendPage continuity', () => {
    const peerScope = { ...scope, channelKind: 'peer' as const };
    const allScope = { ...scope, channelKind: null as null };
    const untypedScope = { ...scope };

    const oldLoad = beginBoardSnapshotLoad(createEmptyOrcaBoardState(peerScope));
    const midLoad = beginBoardSnapshotLoad(createEmptyOrcaBoardState(allScope));
    const curLoad = beginBoardSnapshotLoad(createEmptyOrcaBoardState(peerScope));
    expect(new Set([oldLoad.loadToken, midLoad.loadToken, curLoad.loadToken]).size).toBe(3);

    const oldPeerSnap = makeSnapshot(
      [makeMsg('m1', 1, { channelKind: 'peer', deliveryStatus: 'queued', summary: 'SYNTHETIC_V1' })],
      { afterSeq: 1, channelKind: 'peer' },
    );
    const newPeerSnap = makeSnapshot(
      [makeMsg('m1', 2, { channelKind: 'peer', createdAt: 1001, deliveryStatus: 'cancelled', summary: '' })],
      { afterSeq: 2, channelKind: 'peer' },
    );
    const loadedCurrent = applyBoardSnapshot(curLoad.state, newPeerSnap, { loadToken: curLoad.loadToken });
    const afterLateOldRoundTrip = applyBoardSnapshot(loadedCurrent, oldPeerSnap, { loadToken: oldLoad.loadToken });
    expect(afterLateOldRoundTrip.messagesById['m1']?.deliveryStatus).toBe('cancelled');
    expect(afterLateOldRoundTrip.messagesById['m1']?.summary).toBe('');
    expect(afterLateOldRoundTrip.cursor?.afterSeq).toBe(2);

    const latePeerDelta = makeDelta(
      [makeMsg('m1', 1, { channelKind: 'peer', summary: 'OLD_DELTA' })],
      { afterSeq: 1, channelKind: 'peer' },
    );
    const allSnap = makeSnapshot(
      [
        makeMsg('m-rep', 3, { channelKind: 'lead_report', messageKind: 'report', createdAt: 2000 }),
        makeMsg('m1', 2, { channelKind: 'peer', createdAt: 1001, deliveryStatus: 'cancelled', summary: '' }),
      ],
      { afterSeq: 3, channelKind: null },
    );
    const duringLoadAfterOldDelta = applyBoardDelta(midLoad.state, latePeerDelta);
    expect(duringLoadAfterOldDelta.loadingSnapshot).toBe(true);
    expect(duringLoadAfterOldDelta.snapshotLoadToken).toBe(midLoad.loadToken);
    expect(duringLoadAfterOldDelta.needsFullReset).toBe(false);
    const loadedAllAfterOldDelta = applyBoardSnapshot(duringLoadAfterOldDelta, allSnap, { loadToken: midLoad.loadToken });
    expect(loadedAllAfterOldDelta.orderedMessageIds).toEqual(['m-rep', 'm1']);

    const duringLoad2 = beginBoardSnapshotLoad(createEmptyOrcaBoardState(allScope));
    const duringLoadAfterOldSnap = applyBoardSnapshot(duringLoad2.state, oldPeerSnap, { loadToken: oldLoad.loadToken });
    expect(duringLoadAfterOldSnap.loadingSnapshot).toBe(true);
    expect(duringLoadAfterOldSnap.snapshotLoadToken).toBe(duringLoad2.loadToken);
    const loadedAllAfterOldSnap = applyBoardSnapshot(duringLoadAfterOldSnap, allSnap, { loadToken: duringLoad2.loadToken });
    expect(loadedAllAfterOldSnap.orderedMessageIds).toEqual(['m-rep', 'm1']);

    const afterLateDeltaOnLoadedAll = applyBoardDelta(loadedAllAfterOldDelta, latePeerDelta);
    expect(afterLateDeltaOnLoadedAll.orderedMessageIds).toEqual(['m-rep', 'm1']);
    expect(afterLateDeltaOnLoadedAll.needsFullReset).toBe(false);

    const afterLateSnapOnLoadedAll = applyBoardSnapshot(loadedAllAfterOldDelta, oldPeerSnap, { loadToken: oldLoad.loadToken });
    expect(afterLateSnapOnLoadedAll.orderedMessageIds).toEqual(['m-rep', 'm1']);
    expect(afterLateSnapOnLoadedAll.needsFullReset).toBe(false);

    const untypedLoad = beginBoardSnapshotLoad(createEmptyOrcaBoardState(untypedScope));
    const loadedUntypedAll = applyBoardSnapshot(untypedLoad.state, allSnap, { loadToken: untypedLoad.loadToken });
    const untypedAfterLatePeerDelta = applyBoardDelta(loadedUntypedAll, latePeerDelta);
    expect(untypedAfterLatePeerDelta.orderedMessageIds).toEqual(['m-rep', 'm1']);
    expect(untypedAfterLatePeerDelta.needsFullReset).toBe(false);

    const loadedPeer = applyBoardSnapshot(
      beginBoardSnapshotLoad(createEmptyOrcaBoardState(peerScope)).state,
      oldPeerSnap,
    );
    const serverResetDelta = makeDelta(
      [],
      { afterSeq: 3, channelKind: null },
      { resetRequired: true, resetReason: 'channel_scope_changed' },
    );
    const afterServerReset = applyBoardDelta(loadedPeer, serverResetDelta);
    expect(afterServerReset.needsFullReset).toBe(true);
    expect(afterServerReset.resetReason).toBe('channel_scope_changed');
    expect(afterServerReset.orderedMessageIds).toEqual([]);

    const page1 = {
      ...makeSnapshot(
        [makeMsg('m4', 4, { createdAt: 400 }), makeMsg('m3', 3, { createdAt: 300 })],
        { afterSeq: 4, channelKind: null },
        { hasMore: true, nextBeforeCursor: { createdAt: 300, id: 'm3' } },
      ),
      requestedBeforeCursor: null,
    };
    const p1Load = beginBoardSnapshotLoad(createEmptyOrcaBoardState(allScope));
    let paged = applyBoardSnapshot(p1Load.state, page1, { loadToken: p1Load.loadToken });
    paged = applyBoardDelta(
      paged,
      makeDelta([makeMsg('m1', 5, { createdAt: 100, deliveryStatus: 'cancelled', summary: '' })], { afterSeq: 5, channelKind: null }),
    );
    expect(paged.pendingOutOfWindowById['m1']?.changeSeq).toBe(5);

    const skippedPage3 = {
      ...makeSnapshot(
        [makeMsg('m1', 1, { createdAt: 100, deliveryStatus: 'queued', summary: 'old' })],
        { afterSeq: 5, channelKind: null },
        { hasMore: false, nextBeforeCursor: null },
      ),
      requestedBeforeCursor: { createdAt: 200, id: 'm2' },
    };
    const afterSkippedPage3 = applyBoardSnapshot(paged, skippedPage3, { appendPage: true, loadToken: p1Load.loadToken });
    expect(afterSkippedPage3.orderedMessageIds).toEqual(['m4', 'm3']);
    expect(afterSkippedPage3.hasMoreHistory).toBe(true);
    expect(afterSkippedPage3.nextBeforeCursor).toEqual({ createdAt: 300, id: 'm3' });
    expect(afterSkippedPage3.pendingOutOfWindowById['m1']?.changeSeq).toBe(5);

    const misalignedEmptyTail = {
      ...makeSnapshot([], { afterSeq: 5, channelKind: null }, { hasMore: false, nextBeforeCursor: null }),
      requestedBeforeCursor: { createdAt: 50, id: 'm0' },
    };
    const afterEmptyTail = applyBoardSnapshot(paged, misalignedEmptyTail, { appendPage: true, loadToken: p1Load.loadToken });
    expect(afterEmptyTail.orderedMessageIds).toEqual(['m4', 'm3']);
    expect(afterEmptyTail.hasMoreHistory).toBe(true);
    expect(afterEmptyTail.pendingOutOfWindowById['m1']?.changeSeq).toBe(5);

    const alignedPage2 = {
      ...makeSnapshot(
        [makeMsg('m2', 2, { createdAt: 200 }), makeMsg('m1', 1, { createdAt: 100, deliveryStatus: 'queued', summary: 'old' })],
        { afterSeq: 5, channelKind: null },
        { hasMore: false, nextBeforeCursor: null },
      ),
      requestedBeforeCursor: { createdAt: 300, id: 'm3' },
    };
    const afterAlignedPage2 = applyBoardSnapshot(paged, alignedPage2, { appendPage: true, loadToken: p1Load.loadToken });
    expect(afterAlignedPage2.orderedMessageIds).toEqual(['m4', 'm3', 'm2', 'm1']);
    expect(afterAlignedPage2.messagesById['m1']?.deliveryStatus).toBe('cancelled');
    expect(afterAlignedPage2.hasMoreHistory).toBe(false);
    expect(afterAlignedPage2.pendingOutOfWindowById).toEqual({});
  });

  it('prevents out-of-order delta and unsolicited snapshot responses from rolling back cached link-only changes', () => {
    const baseLink = (overrides: Partial<OrcaBoardSnapshotResponse['links'][number]> = {}) => ({
      id: 'link-ab',
      teamId: 'team-1',
      memberASessionId: 'w-a',
      memberBSessionId: 'w-b',
      status: 'active' as const,
      decisionSource: 'lead' as const,
      linkEpoch: 1,
      createdAt: 1000,
      updatedAt: 1000,
      ...overrides,
    });

    const initialLoad = beginBoardSnapshotLoad(createEmptyOrcaBoardState(scope));
    let state = applyBoardSnapshot(
      initialLoad.state,
      makeSnapshot([makeMsg('m1', 5)], { afterSeq: 5 }, { links: [] }),
      { loadToken: initialLoad.loadToken },
    );

    const deltaBeforeInsert = makeDelta([], { afterSeq: 5 }, { links: [] });
    const deltaAfterInsertVersioned = makeDelta([], { afterSeq: 6 }, { links: [baseLink()] });
    state = applyBoardDelta(state, deltaAfterInsertVersioned);
    expect(state.cursor?.afterSeq).toBe(6);
    expect(state.links).toHaveLength(1);
    expect(state.links[0]?.status).toBe('active');
    const afterStaleBeforeInsert = applyBoardDelta(state, deltaBeforeInsert);
    expect(afterStaleBeforeInsert.links).toHaveLength(1);
    expect(afterStaleBeforeInsert.cursor?.afterSeq).toBe(6);

    const deltaEqualSeqBeforeInsert = makeDelta([], { afterSeq: 6 }, { links: [] });
    const afterEqualSeqBeforeInsert = applyBoardDelta(state, deltaEqualSeqBeforeInsert);
    expect(afterEqualSeqBeforeInsert.links).toHaveLength(1);
    expect(afterEqualSeqBeforeInsert.links[0]?.id).toBe('link-ab');

    const deltaAfterDisconnectSameSeq = makeDelta(
      [],
      { afterSeq: 6 },
      { hasMore: true, links: [baseLink({ status: 'disconnected', linkEpoch: 2, updatedAt: 1100 })] },
    );
    const deltaBeforeDisconnectSameSeq = makeDelta(
      [],
      { afterSeq: 6 },
      { hasMore: true, links: [baseLink({ status: 'active', linkEpoch: 1, updatedAt: 1000 })] },
    );
    state = applyBoardDelta(state, deltaAfterDisconnectSameSeq);
    expect(state.links[0]).toMatchObject({ status: 'disconnected', linkEpoch: 2 });
    const afterStaleDisconnectSameSeq = applyBoardDelta(state, deltaBeforeDisconnectSameSeq);
    expect(afterStaleDisconnectSameSeq.links[0]).toMatchObject({ status: 'disconnected', linkEpoch: 2 });

    const deltaAfterUserLock = makeDelta(
      [],
      { afterSeq: 6 },
      { links: [baseLink({ status: 'disconnected', decisionSource: 'user', linkEpoch: 2, updatedAt: 1200 })] },
    );
    state = applyBoardDelta(state, deltaAfterUserLock);
    expect(state.links[0]).toMatchObject({ decisionSource: 'user', linkEpoch: 2 });
    const afterStaleLeadDecision = applyBoardDelta(state, deltaAfterDisconnectSameSeq);
    expect(afterStaleLeadDecision.links[0]).toMatchObject({ decisionSource: 'user', linkEpoch: 2 });

    const unsolicitedStaleSnapshot = makeSnapshot(
      [makeMsg('m1', 5)],
      { afterSeq: 6 },
      { links: [baseLink({ status: 'active', linkEpoch: 1, updatedAt: 1000 })] },
    );
    const afterUnsolicitedStaleSnap = applyBoardSnapshot(state, unsolicitedStaleSnapshot);
    expect(afterUnsolicitedStaleSnap.links[0]).toMatchObject({
      status: 'disconnected',
      decisionSource: 'user',
      linkEpoch: 2,
    });

    const deltaForwardReconnectAndNewPair = makeDelta(
      [],
      { afterSeq: 7 },
      {
        links: [
          baseLink({ status: 'active', decisionSource: 'user', linkEpoch: 3, updatedAt: 1300 }),
          baseLink({ id: 'link-cd', memberASessionId: 'w-c', memberBSessionId: 'w-d', linkEpoch: 1, updatedAt: 1300 }),
        ],
      },
    );
    state = applyBoardDelta(state, deltaForwardReconnectAndNewPair);
    expect(state.cursor?.afterSeq).toBe(7);
    expect(state.links).toHaveLength(2);
    expect(state.links[0]).toMatchObject({ status: 'active', linkEpoch: 3 });

    const reload = beginBoardSnapshotLoad(state);
    const bufferedStale = makeDelta([], { afterSeq: 7 }, { links: [baseLink({ status: 'disconnected', linkEpoch: 2 })] });
    const reloadingWithBuffered = applyBoardDelta(reload.state, bufferedStale);
    const reloaded = applyBoardSnapshot(
      reloadingWithBuffered,
      makeSnapshot([makeMsg('m1', 5)], { afterSeq: 7 }, { links: deltaForwardReconnectAndNewPair.links! }),
      { loadToken: reload.loadToken },
    );
    expect(reloaded.links).toHaveLength(2);
    expect(reloaded.links[0]).toMatchObject({ status: 'active', linkEpoch: 3 });

    const deltaAuthoritativeDeletionAndNewEdge = makeDelta(
      [],
      { afterSeq: 8 },
      {
        links: [
          baseLink({ id: 'link-cd', memberASessionId: 'w-c', memberBSessionId: 'w-d', linkEpoch: 1, updatedAt: 1300 }),
          baseLink({ id: 'link-ce', memberASessionId: 'w-c', memberBSessionId: 'w-e', linkEpoch: 1, updatedAt: 1400 }),
        ],
      },
    );
    const afterDeletionDelta = applyBoardDelta(reloaded, deltaAuthoritativeDeletionAndNewEdge);
    expect(afterDeletionDelta.cursor?.afterSeq).toBe(8);
    expect(afterDeletionDelta.links.map((l) => l.id)).toEqual(['link-cd', 'link-ce']);

    const deltaAuthoritativeClearAll = makeDelta([], { afterSeq: 9 }, { links: [] });
    const afterClearAllDelta = applyBoardDelta(afterDeletionDelta, deltaAuthoritativeClearAll);
    expect(afterClearAllDelta.cursor?.afterSeq).toBe(9);
    expect(afterClearAllDelta.links).toEqual([]);

    const unsolicitedNewerSnapshotReplacingLinks = makeSnapshot(
      [makeMsg('m1', 5)],
      { afterSeq: 10 },
      {
        links: [
          baseLink({ id: 'link-ef', memberASessionId: 'w-e', memberBSessionId: 'w-f', linkEpoch: 1, updatedAt: 1500 }),
        ],
      },
    );
    const afterUnsolicitedNewerSnap = applyBoardSnapshot(afterDeletionDelta, unsolicitedNewerSnapshotReplacingLinks);
    expect(afterUnsolicitedNewerSnap.cursor?.afterSeq).toBe(10);
    expect(afterUnsolicitedNewerSnap.links.map((l) => l.id)).toEqual(['link-ef']);

    const deltaNextBoardEpoch = makeDelta([], { boardEpoch: 2, afterSeq: 10 }, { links: [] });
    const afterNextEpochDelta = applyBoardDelta(afterUnsolicitedNewerSnap, deltaNextBoardEpoch);
    expect(afterNextEpochDelta.needsFullReset).toBe(true);
    expect(afterNextEpochDelta.resetReason).toBe('board_epoch_changed');
    expect(afterNextEpochDelta.links).toEqual([]);

    const snapNextBoardEpoch = makeSnapshot([makeMsg('m1', 5)], { boardEpoch: 2, afterSeq: 10 }, { links: [] });
    const afterNextEpochSnap = applyBoardSnapshot(afterUnsolicitedNewerSnap, snapNextBoardEpoch);
    expect(afterNextEpochSnap.cursor?.boardEpoch).toBe(2);
    expect(afterNextEpochSnap.links).toEqual([]);
  });
});
