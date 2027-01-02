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
  buildReviewBellHints,
  classifyCorrectionBoardStatus,
  computePeerBoardFlowLayout,
  computePeerBoardMapLayout,
  computePeerBoardRecipientQueue,
  getOpenPendingReviews,
  isUndeliveredTone,
  resolvePeerBoardEntryEligibility,
  resolveReviewPairsForItem,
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
      if (members.length === 14) {
        for (let i = 0; i < mapLayout.nodes.length; i += 1) {
          for (let j = i + 1; j < mapLayout.nodes.length; j += 1) {
            const a = mapLayout.nodes[i]!;
            const b = mapLayout.nodes[j]!;
            const overlapsX = Math.abs(a.x - b.x) < 118;
            const overlapsY = Math.abs(a.y - b.y) < 88;
            expect(overlapsX && overlapsY).toBe(false);
          }
        }
      }

      const flowLayout = computePeerBoardFlowLayout({
        members,
        state,
        pendingReviews: [],
      });
      expect(flowLayout.nodes).toHaveLength(members.length);
      expect(flowLayout.height).toBeGreaterThanOrEqual(420);
    }

    const stackedFlow = computePeerBoardFlowLayout({
      members: smallMembers,
      state,
      pendingReviews: [],
      bellCountBySession: { 'lead-1': 2, 'w-1': 2 },
    });
    const leadFlowNode = stackedFlow.nodeBySessionId['lead-1']!;
    const w2FlowNode = stackedFlow.nodeBySessionId['w-2']!;
    expect(w2FlowNode.y - 28).toBeGreaterThan(leadFlowNode.y + 30 + 2 * 27 - 3);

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

  it('distinguishes open vs resolved reviews, classifies adopted/pending/partial/unreferenced corrections, and pairs multi-correction and multi-report reviews exactly', () => {
    const rep1 = makeMessage({
      id: 'rep-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-1', 'ev-2'],
      deliveryStatus: 'recorded',
      createdAt: 1000,
      changeSeq: 1,
    });
    const rep2 = makeMessage({
      id: 'rep-2',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['corr-1', 'ev-2'],
      deliveryStatus: 'recorded',
      createdAt: 3000,
      changeSeq: 4,
    });
    const rep3 = makeMessage({
      id: 'rep-3',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-c',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-1'],
      deliveryStatus: 'recorded',
      createdAt: 3100,
      changeSeq: 5,
    });
    const corr1 = makeMessage({
      id: 'corr-1',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'ev-1',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      createdAt: 2000,
      changeSeq: 2,
    });
    const corr2 = makeMessage({
      id: 'corr-2',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'ev-2',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      createdAt: 2500,
      changeSeq: 3,
    });
    const corrUnref = makeMessage({
      id: 'corr-unref',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'ev-other',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-c',
      createdAt: 3500,
      changeSeq: 6,
    });

    const reviews: OrcaBoardPendingReviewItem[] = [
      {
        report: rep1,
        resolvedByReportId: null,
        pendingCorrections: [corr2],
        receiptsByCorrectionId: {
          'corr-1': {
            lead: { clientId: 'c1-r1-l', targetSessionId: 'lead-1', state: 'rejected', errorCode: 'DELIVERY_REMOVED', updatedAt: 2100 },
            reporter: { clientId: 'c1-r1-r', targetSessionId: 'worker-a', state: 'queued', errorCode: null, updatedAt: 2100 },
          },
          'corr-2': {
            lead: { clientId: 'c2-r1-l', targetSessionId: 'lead-1', state: 'queued', errorCode: null, updatedAt: 2600 },
            reporter: { clientId: 'c2-r1-r', targetSessionId: 'worker-a', state: 'queued', errorCode: null, updatedAt: 2600 },
          },
        },
      },
      {
        report: rep2,
        resolvedByReportId: null,
        pendingCorrections: [],
        receiptsByCorrectionId: {},
      },
      {
        report: rep3,
        resolvedByReportId: null,
        pendingCorrections: [corr1, corr2],
        receiptsByCorrectionId: {
          'corr-1': {
            lead: { clientId: 'c1-r3-l', targetSessionId: 'lead-1', state: 'queued', errorCode: null, updatedAt: 3200 },
            reporter: { clientId: 'c1-r3-r', targetSessionId: 'worker-c', state: 'accepted', errorCode: null, updatedAt: 3200 },
          },
          'corr-2': {
            lead: { clientId: 'c2-r3-l', targetSessionId: 'lead-1', state: 'accepted', errorCode: null, updatedAt: 3300 },
            reporter: { clientId: 'c2-r3-r', targetSessionId: 'worker-c', state: 'unknown', errorCode: null, updatedAt: 3300 },
          },
        },
      },
    ];

    const state = makeState({ messages: [corrUnref, rep3, rep2, corr2, corr1, rep1] });
    expect(getOpenPendingReviews(reviews).map((r) => r.report.id)).toEqual(['rep-1', 'rep-3']);
    expect(classifyCorrectionBoardStatus({ correctionId: 'corr-1', state, pendingReviews: reviews }).status).toBe('partially_adopted');
    expect(classifyCorrectionBoardStatus({ correctionId: 'corr-2', state, pendingReviews: reviews }).status).toBe('pending_review');
    expect(classifyCorrectionBoardStatus({ correctionId: 'corr-unref', state, pendingReviews: reviews }).status).toBe('unreferenced');

    const resolvedReviews: OrcaBoardPendingReviewItem[] = [
      { report: rep1, resolvedByReportId: 'rep-2', pendingCorrections: [], receiptsByCorrectionId: {} },
      { report: rep2, resolvedByReportId: null, pendingCorrections: [], receiptsByCorrectionId: {} },
    ];
    expect(getOpenPendingReviews(resolvedReviews)).toHaveLength(0);
    expect(classifyCorrectionBoardStatus({ correctionId: 'corr-1', state, pendingReviews: resolvedReviews }).status).toBe('adopted');

    const timeline = buildPeerBoardTimelineItems({ state, pendingReviews: reviews, leadSessionId: 'lead-1', filter: 'all' });
    const corr2Item = timeline.find((it) => it.kind === 'message' && it.id === 'corr-2')!;
    const corr2Pairs = resolveReviewPairsForItem({ focusedItem: corr2Item, state, pendingReviews: reviews, leadSessionId: 'lead-1' });
    expect(corr2Pairs.map((p) => p.key)).toEqual(['rep-1::corr-2', 'rep-3::corr-2']);
    expect(corr2Pairs[0]!.leadStatus.receipt.tone).toBe('queued');
    expect(corr2Pairs[1]!.leadStatus.receipt.tone).toBe('accepted');
    expect(corr2Pairs[1]!.reporterStatus.receipt.tone).toBe('unknown');

    const rep1Item = timeline.find((it) => it.kind === 'message' && it.id === 'rep-1')!;
    expect(rep1Item.receipt.tone).toBe('recorded');
  });

  it('halts Map edges for all undelivered statuses, keeps recorded distinct from accepted, and routes Reporter notice alert branch strictly to Lead', () => {
    const members = buildPeerBoardMembers({
      leadSessionId: 'lead-1',
      leadName: 'Lead',
      leadComputerName: 'Mac',
      localDeviceLabel: 'Mac',
      existingMembers: [
        { id: 'worker-a', name: 'Worker A', executionDeviceId: null },
        { id: 'worker-b', name: 'Worker B', executionDeviceId: null },
      ],
    });

    const terminalStatuses: OrcaBoardMessageSummary['deliveryStatus'][] = [
      'cancelled',
      'merged',
      'voided_disconnected',
      'rejected',
    ];
    for (const status of terminalStatuses) {
      const msg = makeMessage({
        id: `m-${status}`,
        deliveryStatus: status,
        errorCode: status === 'rejected' ? 'DELIVERY_REMOVED' : null,
      });
      const st = makeState({ messages: [msg] });
      const items = buildPeerBoardTimelineItems({ state: st, pendingReviews: [], leadSessionId: 'lead-1', filter: 'all' });
      expect(isUndeliveredTone(items[0]!.receipt.tone)).toBe(true);
      const layout = computePeerBoardMapLayout({
        members,
        links: [],
        items,
        focusedItem: items[0]!,
        state: st,
        pendingReviews: [],
      });
      const primary = layout.edges.find((e) => e.kind === 'primary');
      expect(primary?.blocked).toBe(true);
      expect(primary?.endPoint).toBeDefined();
    }

    const repSkip = makeMessage({
      id: 'rep-skip',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      deliveryStatus: 'recorded',
      reviewNotices: {
        'corr-skip': {
          lead: { clientId: 'l-skip', targetSessionId: 'lead-1', state: 'skipped_inactive', errorCode: null, updatedAt: 2000 },
          reporter: { clientId: 'r-skip', targetSessionId: 'worker-a', state: 'accepted', errorCode: null, updatedAt: 2000 },
        },
      },
    });
    const corrSkip = makeMessage({
      id: 'corr-skip',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      createdAt: 1900,
    });
    const skipState = makeState({ messages: [corrSkip, repSkip] });
    const skipReviews: OrcaBoardPendingReviewItem[] = [
      { report: repSkip, resolvedByReportId: null, pendingCorrections: [corrSkip], receiptsByCorrectionId: repSkip.reviewNotices! },
    ];
    const skipTimeline = buildPeerBoardTimelineItems({ state: skipState, pendingReviews: skipReviews, leadSessionId: 'lead-1', filter: 'all' });
    const skipLeadNotice = skipTimeline.find((it) => it.id === 'notice:rep-skip:corr-skip:lead')!;
    expect(isUndeliveredTone(skipLeadNotice.receipt.tone)).toBe(true);
    const skipMap = computePeerBoardMapLayout({
      members,
      links: [],
      items: skipTimeline,
      focusedItem: skipLeadNotice,
      state: skipState,
      pendingReviews: skipReviews,
    });
    expect(skipMap.edges.find((e) => e.kind === 'alert')?.blocked).toBe(true);

    const rep = makeMessage({
      id: 'rep-rec',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      deliveryStatus: 'recorded',
      reviewNotices: {
        'corr-x': {
          lead: { clientId: 'l-x', targetSessionId: 'lead-1', state: 'rejected', errorCode: 'DELIVERY_REMOVED', updatedAt: 2000 },
          reporter: { clientId: 'r-x', targetSessionId: 'worker-a', state: 'accepted', errorCode: null, updatedAt: 2000 },
        },
      },
    });
    const corr = makeMessage({
      id: 'corr-x',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      createdAt: 1900,
    });
    const st = makeState({ messages: [corr, rep] });
    const reviews: OrcaBoardPendingReviewItem[] = [
      { report: rep, resolvedByReportId: null, pendingCorrections: [corr], receiptsByCorrectionId: rep.reviewNotices! },
    ];
    const items = buildPeerBoardTimelineItems({ state: st, pendingReviews: reviews, leadSessionId: 'lead-1', filter: 'all' });
    const reporterNotice = items.find((it) => it.id === 'notice:rep-rec:corr-x:reporter')!;
    const noticeMap = computePeerBoardMapLayout({
      members,
      links: [],
      items,
      focusedItem: reporterNotice,
      state: st,
      pendingReviews: reviews,
    });
    const alertEdge = noticeMap.edges.find((e) => e.kind === 'alert');
    expect(alertEdge?.toSessionId).toBe('lead-1');
    expect(alertEdge?.blocked).toBe(true);

    const peerOnlyState = { ...st, channelKind: 'peer' as const };
    const peerOnlyItems = buildPeerBoardTimelineItems({ state: peerOnlyState, pendingReviews: reviews, leadSessionId: 'lead-1', filter: 'all' });
    expect(peerOnlyItems.some((it) => it.kind === 'review_notice')).toBe(false);
  });

  it('N2/N3/N4/N9: stabilizes notice order on receipt updates, retains both resolved notices, excludes normal queued from alerts, disambiguates same-prefix bells without otm_ IDs, and marks superseded corrections', () => {
    const rep1 = makeMessage({
      id: 'otm_report_alpha_001',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      createdAt: 1000,
      summary: 'Weekly payment service summary: region A',
      deliveryStatus: 'recorded',
      reviewNotices: {
        otm_corr_001: {
          lead: { clientId: 'c1-lead', targetSessionId: 'lead-1', state: 'accepted', errorCode: null, updatedAt: 9000 },
          reporter: { clientId: 'c1-rep', targetSessionId: 'worker-a', state: 'queued', errorCode: null, updatedAt: 2000 },
        },
        otm_corr_002: {
          lead: { clientId: 'c2-lead', targetSessionId: 'lead-1', state: 'rejected', errorCode: 'DELIVERY_REMOVED', updatedAt: 2500 },
          reporter: { clientId: 'c2-rep', targetSessionId: 'worker-a', state: 'queued', errorCode: null, updatedAt: 2500 },
        },
      },
    });
    const corr1 = makeMessage({
      id: 'otm_corr_001',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      correctsMessageId: 'ev-1',
      createdAt: 1500,
      summary: 'Payment incident threshold update: revision one 47/50',
    });
    const corr1b = makeMessage({
      id: 'otm_corr_001b',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      correctsMessageId: 'otm_corr_001',
      createdAt: 1800,
      summary: 'Payment incident threshold update: revision two 46/50',
    });
    const corr2Cancelled = makeMessage({
      id: 'otm_corr_002',
      messageKind: 'correction',
      senderSessionId: 'worker-c',
      recipientSessionId: 'worker-a',
      correctsMessageId: 'ev-2',
      createdAt: 1600,
      deliveryStatus: 'cancelled',
      summary: 'LEAKED_CANCELLED_CORR_SECRET',
    });
    const newerMsg = makeMessage({
      id: 'm-newer',
      senderSessionId: 'worker-c',
      recipientSessionId: 'worker-d',
      createdAt: 5000,
      summary: 'Truly newest message',
    });
    const rep2 = makeMessage({
      id: 'otm_report_alpha_002',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      createdAt: 6000,
      adoptedMessageIds: ['otm_corr_001b'],
      summary: 'Weekly payment service summary: region B',
      deliveryStatus: 'recorded',
    });

    const liveQueue: OrcaBoardLiveQueueOverlay = {
      accountScopeId: 'acct-1',
      hostInstanceId: 'host-1',
      syncEpoch: 1,
      teamId: 'team-1',
      liveQueueSeq: 1,
      updatedAt: 9100,
      recipientBusyBySession: { 'worker-a': true },
      queuePausedBySession: {},
      queueRestoredBySession: { 'lead-1': true, 'worker-a': true },
      queuedByMessageId: {},
      queuedReviewNoticesByClientId: {
        'c1-rep': {
          clientId: 'c1-rep',
          reportMessageId: rep1.id,
          correctionId: corr1.id,
          targetSessionId: 'worker-a',
          recipientRole: 'reporter',
          position: 0,
          deliveryMode: 'queue',
          held: false,
          consuming: false,
        },
        'c2-rep': {
          clientId: 'c2-rep',
          reportMessageId: rep1.id,
          correctionId: corr2Cancelled.id,
          targetSessionId: 'worker-a',
          recipientRole: 'reporter',
          position: 1,
          deliveryMode: 'queue',
          held: false,
          consuming: false,
        },
      },
    };

    const preResolveState = makeState({ messages: [newerMsg, corr1b, corr2Cancelled, corr1, rep1], liveQueue });
    const preResolveReviews: OrcaBoardPendingReviewItem[] = [
      {
        report: rep1,
        resolvedByReportId: null,
        pendingCorrections: [corr1, corr2Cancelled],
        receiptsByCorrectionId: rep1.reviewNotices!,
      },
    ];
    const preTimeline = buildPeerBoardTimelineItems({
      state: preResolveState,
      pendingReviews: preResolveReviews,
      leadSessionId: 'lead-1',
      filter: 'all',
    });
    expect(preTimeline[0]?.id).toBe('m-newer');
    const c1LeadIdx = preTimeline.findIndex((it) => it.id === `notice:${rep1.id}:${corr1.id}:lead`);
    const c1RepIdx = preTimeline.findIndex((it) => it.id === `notice:${rep1.id}:${corr1.id}:reporter`);
    expect(c1LeadIdx).toBeGreaterThan(0);
    expect(c1LeadIdx).toBeLessThan(c1RepIdx);

    const resolvedState = makeState({ messages: [rep2, newerMsg, corr1b, corr2Cancelled, corr1, rep1], liveQueue });
    const resolvedReviews: OrcaBoardPendingReviewItem[] = [
      { report: rep1, resolvedByReportId: rep2.id, pendingCorrections: [], receiptsByCorrectionId: {} },
      { report: rep2, resolvedByReportId: null, pendingCorrections: [], receiptsByCorrectionId: {} },
    ];
    const resolvedAll = buildPeerBoardTimelineItems({
      state: resolvedState,
      pendingReviews: resolvedReviews,
      leadSessionId: 'lead-1',
      filter: 'all',
    });
    const c1LeadResolved = resolvedAll.find((it) => it.id === `notice:${rep1.id}:${corr1.id}:lead`);
    const c1RepResolved = resolvedAll.find((it) => it.id === `notice:${rep1.id}:${corr1.id}:reporter`);
    expect(c1LeadResolved?.kind).toBe('review_notice');
    expect(c1RepResolved?.kind).toBe('review_notice');
    if (c1LeadResolved?.kind === 'review_notice' && c1RepResolved?.kind === 'review_notice') {
      expect(c1LeadResolved.reportStatus).toBe('resolved');
      expect(c1LeadResolved.receipt.tone).toBe('accepted');
      expect(c1RepResolved.reportStatus).toBe('resolved');
      expect(c1RepResolved.receipt.tone).toBe('queued');
    }
    const resolvedAlerts = buildPeerBoardTimelineItems({
      state: resolvedState,
      pendingReviews: resolvedReviews,
      leadSessionId: 'lead-1',
      filter: 'alerts',
    });
    expect(resolvedAlerts.some((it) => it.id === `notice:${rep1.id}:${corr1.id}:reporter`)).toBe(false);
    expect(resolvedAlerts.some((it) => it.id === `notice:${rep1.id}:${corr1.id}:lead`)).toBe(false);
    expect(resolvedAlerts.some((it) => it.id === `notice:${rep1.id}:${corr2Cancelled.id}:lead`)).toBe(true);

    const missingReviewDataTimeline = buildPeerBoardTimelineItems({
      state: preResolveState,
      pendingReviews: [],
      leadSessionId: 'lead-1',
      filter: 'all',
    });
    const fallbackNotice = missingReviewDataTimeline.find((it) => it.id === `notice:${rep1.id}:${corr1.id}:lead`);
    expect(fallbackNotice?.kind === 'review_notice' && fallbackNotice.reportStatus).toBe('pending_review');

    expect(classifyCorrectionBoardStatus({ correctionId: corr1.id, state: resolvedState, pendingReviews: resolvedReviews }).status).toBe('superseded');
    expect(classifyCorrectionBoardStatus({ correctionId: corr1b.id, state: resolvedState, pendingReviews: resolvedReviews }).status).toBe('adopted');

    const rep1Pairs = resolveReviewPairsForItem({
      focusedItem: preTimeline.find((it) => it.id === rep1.id)!,
      state: preResolveState,
      pendingReviews: preResolveReviews,
      leadSessionId: 'lead-1',
    });
    const hints = buildReviewBellHints({
      pairs: rep1Pairs,
      displayNameOf: (sid) => (sid === 'worker-b' ? 'Backend' : sid === 'worker-c' ? 'QA' : sid),
    });
    expect(Object.values(hints).every((h) => !h.includes('otm_') && !h.includes('LEAKED_CANCELLED_CORR_SECRET'))).toBe(true);
    expect(new Set(Object.values(hints)).size).toBe(2);

    const samePrefixReviews: OrcaBoardPendingReviewItem[] = [
      {
        report: rep1,
        resolvedByReportId: null,
        pendingCorrections: [corr1, corr1b],
        receiptsByCorrectionId: {},
      },
    ];
    const samePrefixPairs = resolveReviewPairsForItem({
      focusedItem: preTimeline.find((it) => it.id === rep1.id)!,
      state: preResolveState,
      pendingReviews: samePrefixReviews,
      leadSessionId: 'lead-1',
    });
    const samePrefixHints = buildReviewBellHints({
      pairs: samePrefixPairs,
      displayNameOf: (sid) => sid,
    });
    expect(samePrefixHints[`${rep1.id}::${corr1.id}`]).not.toBe(samePrefixHints[`${rep1.id}::${corr1b.id}`]);
    expect(Object.values(samePrefixHints).every((h) => !h.includes('otm_'))).toBe(true);
  });
});
