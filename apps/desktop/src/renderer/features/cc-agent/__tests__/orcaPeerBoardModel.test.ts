import { describe, expect, it } from 'vitest';
import type {
  OrcaBoardClientState,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
  OrcaBoardPendingReviewItem,
  OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';
import {
  buildPeerBoardMembers,
  buildPeerBoardTimelineItems,
  computePeerBoardFlowLayout,
  computePeerBoardMapLayout,
  computePeerBoardRecipientQueue,
  resolvePeerBoardEntryEligibility,
} from '../orcaPeerBoardModel';

function makeSettings(effectiveEnabled: boolean): OrcaPeerCollabSettingsView {
  return {
    enabled: effectiveEnabled,
    effectiveEnabled,
    envMode: 'on',
    isCustomized: effectiveEnabled,
    defaults: { enabled: false },
  };
}

function makeMessage(overrides: Partial<OrcaBoardMessageSummary> & { id: string }): OrcaBoardMessageSummary {
  const { id, ...rest } = overrides;
  return {
    id,
    teamId: 'team-1',
    senderSessionId: 'worker-a',
    recipientSessionId: 'worker-b',
    requestId: `req-${id}`,
    channelKind: 'peer',
    linkEpoch: 1,
    messageKind: 'request',
    expectsReply: false,
    replyToMessageIds: [],
    correctsMessageId: null,
    adoptedMessageIds: [],
    assignmentId: null,
    summary: `Summary for ${id}`,
    bodyTruncated: false,
    deliveryMode: 'queue',
    deliveryStatus: 'accepted',
    mergedIntoMessageId: null,
    errorCode: null,
    errorMessage: null,
    voidNotifiedAt: null,
    revision: 1,
    changeSeq: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    reviewNotices: null,
    ...rest,
  };
}

function makeState(params: {
  messages?: OrcaBoardMessageSummary[];
  liveQueue?: OrcaBoardLiveQueueOverlay | null;
}): OrcaBoardClientState {
  const messagesById: Record<string, OrcaBoardMessageSummary> = {};
  const orderedMessageIds: string[] = [];
  for (const m of params.messages ?? []) {
    messagesById[m.id] = m;
    orderedMessageIds.push(m.id);
  }
  return {
    accountScopeId: 'acct-1',
    teamId: 'team-1',
    callerSessionId: 'lead-1',
    callerRole: 'lead',
    channelKind: null,
    teamStatus: 'active',
    cursor: {
      accountScopeId: 'acct-1',
      hostInstanceId: 'host-1',
      dbInstanceId: 'db-1',
      syncEpoch: 1,
      teamId: 'team-1',
      teamCreatedAt: 1_700_000_000_000,
      boardEpoch: 1,
      afterSeq: 10,
      callerSessionId: 'lead-1',
      callerRole: 'lead',
      channelKind: null,
    },
    messagesById,
    pendingOutOfWindowById: {},
    orderedMessageIds,
    links: [],
    liveQueue: params.liveQueue ?? null,
    nextBeforeCursor: null,
    hasMoreHistory: false,
    hasMoreDelta: false,
    totalAuthorizedCount: orderedMessageIds.length,
    loadingSnapshot: false,
    snapshotLoadToken: 1,
    liveQueueLoadToken: 1,
    bufferedDeltas: [],
    needsFullReset: false,
    resetReason: null,
  };
}

describe('orcaPeerBoardModel', () => {
  it('enforces default-OFF, active-team, and local-Lead entry eligibility', () => {
    expect(
      resolvePeerBoardEntryEligibility({
        settings: makeSettings(false),
        existingTeamId: 'team-1',
        existingLeadSessionId: 'lead-1',
        existingMembersCount: 2,
        showingProgress: false,
      }),
    ).toEqual({ status: 'hidden' });

    expect(
      resolvePeerBoardEntryEligibility({
        settings: makeSettings(true),
        existingTeamId: 'team-1',
        existingLeadSessionId: 'lead-1',
        existingMembersCount: 2,
        showingProgress: true,
      }),
    ).toEqual({ status: 'hidden' });

    expect(
      resolvePeerBoardEntryEligibility({
        settings: makeSettings(true),
        existingTeamId: 'team-1',
        existingLeadSessionId: 'lead-1',
        existingMembersCount: 2,
        showingProgress: false,
        leadComputerIsCurrent: false,
      }),
    ).toEqual({ status: 'hidden' });

    expect(
      resolvePeerBoardEntryEligibility({
        settings: makeSettings(true),
        existingTeamId: 'team-1',
        existingLeadSessionId: 'lead-1',
        existingMembersCount: 2,
        showingProgress: false,
        existingMemberHostId: 'remote-dev-9',
        selfDeviceId: 'local-dev-1',
      }),
    ).toEqual({ status: 'hidden' });

    expect(
      resolvePeerBoardEntryEligibility({
        settings: makeSettings(true),
        existingTeamId: 'team-1',
        existingLeadSessionId: 'lead-1',
        existingMembersCount: 2,
        showingProgress: false,
        leadComputerIsCurrent: true,
        existingMemberHostId: 'local-dev-1',
        selfDeviceId: 'local-dev-1',
      }),
    ).toEqual({ status: 'eligible' });
  });

  it('disambiguates duplicate member names and includes archived extra sessions', () => {
    const members = buildPeerBoardMembers({
      leadSessionId: 'lead-1',
      leadName: 'Main Lead',
      leadComputerName: 'MacBook Pro',
      localDeviceLabel: 'This computer',
      existingMembers: [
        { id: 'w-alpha', sessionId: 'worker-alpha-1111', name: 'Reviewer', executionDeviceId: null },
        { id: 'w-beta', sessionId: 'worker-beta-2222', name: 'Reviewer', executionDeviceId: 'dev-remote', isRemoteExecution: true },
      ],
      resolveDeviceName: (id) => (id === 'dev-remote' ? 'Mac Studio' : null),
      extraSessionIds: ['archived-worker-9999', 'lead-1'],
    });

    expect(members.map((m) => m.sessionId)).toEqual([
      'lead-1',
      'worker-alpha-1111',
      'worker-beta-2222',
      'archived-worker-9999',
    ]);
    expect(members[1]!.disambiguator).toContain('This computer');
    expect(members[2]!.disambiguator).toContain('Mac Studio');
    expect(members[1]!.disambiguator).not.toBe(members[2]!.disambiguator);
    expect(members[3]!.archived).toBe(true);
  });

  it('hides original summary text for cancelled, merged, and disconnected-voided messages', () => {
    const mCancelled = makeMessage({
      id: 'm-cancel',
      deliveryStatus: 'cancelled',
      summary: 'SECRET_CANCELLED_BODY',
      createdAt: 1000,
    });
    const mMerged = makeMessage({
      id: 'm-merge',
      deliveryStatus: 'merged',
      summary: 'SECRET_MERGED_BODY',
      createdAt: 2000,
    });
    const mVoided = makeMessage({
      id: 'm-void',
      deliveryStatus: 'voided_disconnected',
      summary: 'SECRET_VOIDED_BODY',
      createdAt: 3000,
    });
    const mOk = makeMessage({
      id: 'm-ok',
      deliveryStatus: 'accepted',
      summary: 'VISIBLE_OK_BODY',
      createdAt: 4000,
    });

    const items = buildPeerBoardTimelineItems({
      state: makeState({ messages: [mOk, mVoided, mMerged, mCancelled] }),
      pendingReviews: [],
      leadSessionId: 'lead-1',
      filter: 'all',
    });

    const byId = Object.fromEntries(items.map((item) => [item.id, item]));
    expect(byId['m-cancel']!.summaryText).toBe('');
    expect(byId['m-merge']!.summaryText).toBe('');
    expect(byId['m-void']!.summaryText).toBe('');
    expect(byId['m-ok']!.summaryText).toBe('VISIBLE_OK_BODY');
  });

  it('renders independent Lead/Reporter review receipts, never fakes accepted on missing receipt, and preserves N5 removed side', () => {
    const report = makeMessage({
      id: 'rep-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-1'],
      summary: 'Initial conclusion using ev-1',
      createdAt: 2000,
      changeSeq: 2,
      reviewNotices: {
        'corr-1': {
          lead: {
            clientId: 'rev-lead-1',
            targetSessionId: 'lead-1',
            state: 'rejected',
            errorCode: 'DELIVERY_REMOVED',
            updatedAt: 3200,
          },
          reporter: {
            clientId: 'rev-rep-1',
            targetSessionId: 'worker-a',
            state: 'accepted',
            errorCode: null,
            updatedAt: 3150,
          },
        },
        'corr-2': {
          lead: null,
          reporter: null,
        },
      },
    });
    const corr1 = makeMessage({
      id: 'corr-1',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'ev-1',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      summary: 'Correction 1 still unaddressed',
      createdAt: 3000,
      changeSeq: 3,
    });
    const corrMissingReceipt = makeMessage({
      id: 'corr-2',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'ev-1',
      senderSessionId: 'worker-c',
      recipientSessionId: 'worker-a',
      summary: 'Correction 2 missing receipt',
      createdAt: 4000,
      changeSeq: 4,
    });

    const pendingReview: OrcaBoardPendingReviewItem = {
      report,
      resolvedByReportId: null,
      pendingCorrections: [corr1, corrMissingReceipt],
      receiptsByCorrectionId: report.reviewNotices!,
    };

    const items = buildPeerBoardTimelineItems({
      state: makeState({ messages: [corrMissingReceipt, corr1, report] }),
      pendingReviews: [pendingReview],
      leadSessionId: 'lead-1',
      filter: 'all',
    });

    const reportItem = items.find((it) => it.kind === 'message' && it.id === 'rep-1');
    expect(reportItem?.kind === 'message' && reportItem.unaddressedCorrectionCount).toBe(2);

    const leadNotice1 = items.find((it) => it.kind === 'review_notice' && it.id === 'notice:rep-1:corr-1:lead');
    const repNotice1 = items.find((it) => it.kind === 'review_notice' && it.id === 'notice:rep-1:corr-1:reporter');
    expect(leadNotice1?.receipt.tone).toBe('rejected');
    expect(leadNotice1?.receipt.errorCode).toBe('DELIVERY_REMOVED');
    expect(repNotice1?.receipt.tone).toBe('accepted');

    const leadNotice2 = items.find((it) => it.kind === 'review_notice' && it.id === 'notice:rep-1:corr-2:lead');
    expect(leadNotice2?.receipt.tone).toBe('triggered');
    expect(leadNotice2?.receipt.tone).not.toBe('accepted');

    const alertsOnly = buildPeerBoardTimelineItems({
      state: makeState({
        messages: [
          makeMessage({ id: 'plain-ok', deliveryStatus: 'accepted', createdAt: 1000 }),
          report,
          corr1,
        ],
      }),
      pendingReviews: [pendingReview],
      leadSessionId: 'lead-1',
      filter: 'alerts',
    });
    expect(alertsOnly.some((it) => it.id === 'plain-ok')).toBe(false);
    expect(alertsOnly.some((it) => it.id === 'rep-1')).toBe(true);
    expect(alertsOnly.some((it) => it.id === 'notice:rep-1:corr-1:lead')).toBe(true);
  });

  it('projects recipient queue with FIFO ordering, held/paused flags, and excludes settled/invalidated items', () => {
    const m1 = makeMessage({ id: 'q-1', deliveryStatus: 'queued', recipientSessionId: 'worker-b' });
    const m2 = makeMessage({ id: 'q-2', deliveryStatus: 'accepted', recipientSessionId: 'worker-b' });
    const m3 = makeMessage({ id: 'q-3', deliveryStatus: 'cancelled', recipientSessionId: 'worker-b' });

    const liveQueue: OrcaBoardLiveQueueOverlay = {
      accountScopeId: 'acct-1',
      hostInstanceId: 'host-1',
      syncEpoch: 1,
      teamId: 'team-1',
      liveQueueSeq: 5,
      updatedAt: 5000,
      recipientBusyBySession: { 'worker-b': true, 'lead-1': false },
      queuePausedBySession: { 'worker-b': true },
      queueRestoredBySession: { 'worker-b': true },
      queuedByMessageId: {
        'q-1': {
          messageId: 'q-1',
          recipientSessionId: 'worker-b',
          senderSessionId: 'worker-a',
          position: 1,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: true,
          consuming: false,
          editable: false,
          cancellable: false,
          mergeable: false,
        },
        'q-2': {
          messageId: 'q-2',
          recipientSessionId: 'worker-b',
          senderSessionId: 'worker-a',
          position: 2,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: false,
          consuming: false,
          editable: false,
          cancellable: false,
          mergeable: false,
        },
        'q-3': {
          messageId: 'q-3',
          recipientSessionId: 'worker-b',
          senderSessionId: 'worker-a',
          position: 3,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: false,
          consuming: false,
          editable: false,
          cancellable: false,
          mergeable: false,
        },
      },
      queuedReviewNoticesByClientId: {
        'rev-live-1': {
          clientId: 'rev-live-1',
          reportMessageId: 'rep-1',
          correctionId: 'corr-1',
          targetSessionId: 'worker-b',
          recipientRole: 'reporter',
          position: 4,
          deliveryMode: 'queue',
          held: false,
          consuming: false,
        },
      },
    };

    const snapshot = computePeerBoardRecipientQueue({
      sessionId: 'worker-b',
      state: makeState({ messages: [m1, m2, m3], liveQueue }),
      pendingReviews: [],
    });

    expect(snapshot.busy).toBe(true);
    expect(snapshot.paused).toBe(true);
    expect(snapshot.entries.map((e) => e.messageId)).toEqual(['q-1', 'corr-1']);
    expect(snapshot.entries[0]!.held).toBe(true);
    expect(snapshot.entries[0]!.displayPosition).toBe(2);
    expect(snapshot.entries[1]!.kind).toBe('review_notice');
    expect(snapshot.entries[1]!.displayPosition).toBe(3);

    const timeline = buildPeerBoardTimelineItems({
      state: makeState({ messages: [m1, m2, m3], liveQueue }),
      pendingReviews: [],
      leadSessionId: 'lead-1',
      filter: 'all',
    });
    const q1Item = timeline.find((it) => it.kind === 'message' && it.id === 'q-1');
    expect(q1Item?.receipt.queuePosition).toBe(2);

    const voidedAhead = makeMessage({ id: 'q-void', deliveryStatus: 'voided_disconnected', recipientSessionId: 'worker-b' });
    const liveQueueWithVoidedAhead: OrcaBoardLiveQueueOverlay = {
      ...liveQueue,
      queuedByMessageId: {
        'q-void': {
          ...liveQueue.queuedByMessageId['q-1']!,
          messageId: 'q-void',
          position: 0,
          held: false,
        },
        'q-1': {
          ...liveQueue.queuedByMessageId['q-1']!,
          position: 1,
        },
      },
      queuedReviewNoticesByClientId: {},
    };
    const voidedState = makeState({ messages: [voidedAhead, m1], liveQueue: liveQueueWithVoidedAhead });
    const voidedSnapshot = computePeerBoardRecipientQueue({
      sessionId: 'worker-b',
      state: voidedState,
      pendingReviews: [],
    });
    const voidedTimeline = buildPeerBoardTimelineItems({
      state: voidedState,
      pendingReviews: [],
      leadSessionId: 'lead-1',
      filter: 'all',
    });
    expect(voidedSnapshot.entries).toHaveLength(1);
    expect(voidedSnapshot.entries[0]!.displayPosition).toBe(1);
    expect(voidedTimeline.find((it) => it.kind === 'message' && it.id === 'q-1')?.receipt.queuePosition).toBe(1);
  });

  it('computes finite obstacle-avoidant Map and Flow layouts for both small and 14-member teams', () => {
    const smallMembers = buildPeerBoardMembers({
      leadSessionId: 'lead-1',
      leadName: 'Lead',
      leadComputerName: 'Mac',
      localDeviceLabel: 'Mac',
      existingMembers: [
        { id: 'w-1', name: 'Worker 1', executionDeviceId: null },
        { id: 'w-2', name: 'Worker 2', executionDeviceId: null },
      ],
    });
    const largeMembers = buildPeerBoardMembers({
      leadSessionId: 'lead-1',
      leadName: 'Lead',
      leadComputerName: 'Mac',
      localDeviceLabel: 'Mac',
      existingMembers: Array.from({ length: 13 }, (_, idx) => ({
        id: `w-${idx + 1}`,
        name: `Worker ${idx + 1}`,
        executionDeviceId: null,
      })),
    });

    const msg = makeMessage({ id: 'm-1', senderSessionId: 'w-1', recipientSessionId: 'w-2' });
    const state = makeState({ messages: [msg] });
    const timeline = buildPeerBoardTimelineItems({
      state,
      pendingReviews: [],
      leadSessionId: 'lead-1',
      filter: 'all',
    });

    for (const members of [smallMembers, largeMembers]) {
      const mapLayout = computePeerBoardMapLayout({
        members,
        links: [],
        items: timeline,
        focusedItem: timeline[0] ?? null,
        state,
        pendingReviews: [],
      });
      expect(mapLayout.nodes).toHaveLength(members.length);
      for (const n of mapLayout.nodes) {
        expect(Number.isFinite(n.x)).toBe(true);
        expect(Number.isFinite(n.y)).toBe(true);
      }
      expect(mapLayout.edges.some((e) => e.kind === 'primary')).toBe(true);

      const flowLayout = computePeerBoardFlowLayout({
        members,
        state,
        pendingReviews: [],
      });
      expect(flowLayout.nodes).toHaveLength(members.length);
      expect(flowLayout.height).toBeGreaterThanOrEqual(420);
    }

    const crossMembers = buildPeerBoardMembers({
      leadSessionId: 'lead-1',
      leadName: 'Lead',
      leadComputerName: 'Mac',
      localDeviceLabel: 'Mac',
      existingMembers: [
        { id: 'w-top', name: 'Top', executionDeviceId: null },
        { id: 'w-right', name: 'Right', executionDeviceId: null },
        { id: 'w-bottom', name: 'Bottom', executionDeviceId: null },
        { id: 'w-left', name: 'Left', executionDeviceId: null },
      ],
    });
    const rep = makeMessage({
      id: 'rep-cross',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'w-top',
      recipientSessionId: 'lead-1',
      reviewNotices: {
        'corr-cross': {
          lead: {
            clientId: 'rev-cross-lead',
            targetSessionId: 'lead-1',
            state: 'queued',
            errorCode: null,
            updatedAt: 2000,
          },
          reporter: null,
        },
      },
    });
    const corr = makeMessage({
      id: 'corr-cross',
      messageKind: 'correction',
      senderSessionId: 'w-bottom',
      recipientSessionId: 'w-top',
      createdAt: 1900,
    });
    const crossState = makeState({ messages: [corr, rep] });
    const crossTimeline = buildPeerBoardTimelineItems({
      state: crossState,
      pendingReviews: [{ report: rep, resolvedByReportId: null, pendingCorrections: [corr], receiptsByCorrectionId: rep.reviewNotices! }],
      leadSessionId: 'lead-1',
      filter: 'all',
    });
    const noticeFocus = crossTimeline.find((item) => item.kind === 'review_notice') ?? null;
    expect(noticeFocus).not.toBeNull();
    const crossMap = computePeerBoardMapLayout({
      members: crossMembers,
      links: [],
      items: crossTimeline,
      focusedItem: noticeFocus,
      state: crossState,
      pendingReviews: [{ report: rep, resolvedByReportId: null, pendingCorrections: [corr], receiptsByCorrectionId: rep.reviewNotices! }],
    });
    expect(crossMap.triggerPoint).not.toBeNull();
    for (const node of crossMap.nodes) {
      const dist = Math.hypot(crossMap.triggerPoint!.x - node.x, crossMap.triggerPoint!.y - node.y);
      expect(dist).toBeGreaterThanOrEqual(105);
    }
  });
});
