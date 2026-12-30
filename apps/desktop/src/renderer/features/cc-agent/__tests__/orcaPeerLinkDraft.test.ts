import { describe, expect, it } from 'vitest';
import type {
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
  OrcaBoardPageCursor,
} from '@cindy/maker-shared/orca-peer-board-sync';
import {
  adoptServerLinksKeepingDraftEdits,
  applyPeerLinkChangeToDraft,
  buildDisconnectImpactSignature,
  buildDisconnectImpactsFromPreview,
  buildPeerLinkMembers,
  buildPreconditionedLinkChanges,
  canonicalPeerPair,
  classifyPeerLinkSaveChangeKind,
  collectDisconnectImpactsWithBoundedPaging,
  computeDisconnectImpact,
  computeOverrideOwnershipUpgradeChanges,
  computePairDisconnectImpact,
  computePairPendingDeliveryCount,
  computePeerLinkDeltaChanges,
  createPeerLinkDraft,
  detectInvalidDraftEndpoints,
  detectPeerLinkConflicts,
  formatMemberWithDisambiguator,
  getPairVisualState,
  groupPeerLinkMembersByDevice,
  hasSnapshotDisconnectPreviewCapability,
  indexLinksByPair,
  isPairActiveInDraft,
  listConnectedPeers,
  mergePeerLinkChanges,
  mergeSavedServerLinks,
  parsePeerPairKey,
  peerPairKey,
  pruneInvalidDraftChanges,
  pruneLocalStateAfterSave,
  resolvePeerOrchestrationEntryEligibility,
  sameSnapshotScopeIdentity,
  shouldAcceptLiveQueueOverlay,
  summarizeMemberPeerRelations,
  undoPeerLinkDraft,
} from '../orcaPeerLinkDraft';
import type { WorkerTeamDevice, WorkerTeamExistingMember } from '../workerTeamDraft';

function makeLink(overrides: Partial<OrcaBoardLinkView> & {
  memberASessionId: string;
  memberBSessionId: string;
}): OrcaBoardLinkView {
  return {
    id: `link-${overrides.memberASessionId}-${overrides.memberBSessionId}`,
    teamId: 'team-1',
    status: 'active',
    linkEpoch: 1,
    decisionSource: 'user',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeExistingMember(
  id: string,
  name: string,
  overrides: Partial<WorkerTeamExistingMember> = {},
): WorkerTeamExistingMember {
  return {
    id,
    sessionId: `session-${id}`,
    name,
    executionDeviceId: null,
    isRemoteExecution: false,
    ...overrides,
  };
}

function makeLiveQueue(
  queuedByMessageId: OrcaBoardLiveQueueOverlay['queuedByMessageId'] = {},
): OrcaBoardLiveQueueOverlay {
  return {
    teamId: 'team-1',
    accountScopeId: 'acct-1',
    hostInstanceId: 'host-1',
    syncEpoch: 1,
    liveQueueSeq: 1,
    recipientBusyBySession: {},
    queuePausedBySession: {},
    queueRestoredBySession: {},
    queuedByMessageId,
    queuedReviewNoticesByClientId: {},
    updatedAt: 1000,
  };
}

function makeMessageSummary(
  overrides: Partial<OrcaBoardMessageSummary> & Pick<OrcaBoardMessageSummary, 'id' | 'senderSessionId' | 'recipientSessionId' | 'deliveryStatus'>,
): OrcaBoardMessageSummary {
  return {
    teamId: 'team-1',
    requestId: `req-${overrides.id}`,
    channelKind: 'peer',
    linkEpoch: 1,
    messageKind: 'request',
    expectsReply: false,
    replyToMessageIds: [],
    correctsMessageId: null,
    adoptedMessageIds: [],
    assignmentId: null,
    summary: 'msg',
    bodyTruncated: false,
    deliveryMode: 'queue',
    mergedIntoMessageId: null,
    errorCode: null,
    errorMessage: null,
    voidNotifiedAt: null,
    revision: 1,
    changeSeq: 1,
    createdAt: 100,
    updatedAt: 100,
    reviewNotices: null,
    ...overrides,
  };
}

describe('orcaPeerLinkDraft', () => {
  it('canonicalizes peer pairs symmetrically and rejects empty or self links', () => {
    expect(canonicalPeerPair('s-b', 's-a')).toEqual(['s-a', 's-b']);
    expect(canonicalPeerPair('s-a', 's-b')).toEqual(['s-a', 's-b']);
    expect(canonicalPeerPair('s-a', 's-a')).toBeNull();
    expect(canonicalPeerPair(' ', 's-b')).toBeNull();
    expect(peerPairKey('s-b', 's-a')).toBe('s-a::s-b');
    expect(parsePeerPairKey('s-a::s-b')).toEqual(['s-a', 's-b']);
    expect(parsePeerPairKey('invalid')).toBeNull();
  });

  it('disambiguates duplicate names across projects, worktree branches, and no-project folders', () => {
    const devices: WorkerTeamDevice[] = [
      { deviceId: 'dev-remote', name: 'Office Mac', platform: 'darwin', online: true, supported: true },
    ];
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeExistingMember('w1', 'Alex', { projectLabel: 'desktop-app', projectPath: '/repo/desktop-app' }),
        makeExistingMember('w2', 'Alex', { projectLabel: 'mobile-app', projectPath: '/repo/mobile-app' }),
        makeExistingMember('w3', 'Sam', { projectLabel: 'core', worktreeBranch: 'feat/sync' }),
        makeExistingMember('w4', 'Sam', { projectLabel: 'core', worktreeBranch: 'fix/queue' }),
        makeExistingMember('w5', 'Taylor', { projectPath: '/work/alpha/docs' }),
        makeExistingMember('w6', 'Taylor', {}),
        makeExistingMember('w7', 'Unique', { projectLabel: 'solo' }),
        makeExistingMember('w8', 'RemoteWorker', { executionDeviceId: 'dev-remote', isRemoteExecution: true }),
        makeExistingMember('w9', 'Unbound', { sessionId: '' }),
      ],
      existingNames: new Map(),
      devices,
      localDeviceName: 'Local Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote Device',
    });

    expect(formatMemberWithDisambiguator(members[0]!)).toBe('Alex (desktop-app)');
    expect(formatMemberWithDisambiguator(members[1]!)).toBe('Alex (mobile-app)');
    expect(formatMemberWithDisambiguator(members[2]!)).toBe('Sam (feat/sync)');
    expect(formatMemberWithDisambiguator(members[3]!)).toBe('Sam (fix/queue)');
    expect(formatMemberWithDisambiguator(members[4]!)).toBe('Taylor (alpha/docs)');
    expect(formatMemberWithDisambiguator(members[5]!)).toBe('Taylor (#6)');
    expect(formatMemberWithDisambiguator(members[6]!)).toBe('Unique');

    expect(members[7]!.isRemote).toBe(true);
    expect(members[7]!.connectable).toBe(false);
    expect(members[7]!.unconnectableReason).toBe('remote_device');
    expect(members[8]!.connectable).toBe(false);
    expect(members[8]!.unconnectableReason).toBe('missing_session');

    const groups = groupPeerLinkMembersByDevice(members, 'Local Mac', 'darwin');
    expect(groups).toHaveLength(2);
    expect(groups[0]!.isRemote).toBe(false);
    expect(groups[0]!.members).toHaveLength(8);
    expect(groups[1]!.isRemote).toBe(true);
    expect(groups[1]!.name).toBe('Office Mac');
    expect(groups[1]!.members.map((m) => m.workerId)).toEqual(['w8']);
  });

  it('computes delta-only changes, handles undo, and produces empty delta for net-zero edits', () => {
    const initial = createPeerLinkDraft([
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', status: 'active' }),
      makeLink({ memberASessionId: 's-b', memberBSessionId: 's-c', status: 'disconnected' }),
    ]);

    expect(isPairActiveInDraft(initial, 's-b', 's-a')).toBe(true);
    expect(listConnectedPeers(initial, 's-a')).toEqual(['s-b']);
    expect(computePeerLinkDeltaChanges(initial)).toEqual([]);

    const noOp = applyPeerLinkChangeToDraft(initial, 's-a', 's-b', 'connect');
    expect(noOp.changed).toBe(false);
    expect(noOp.draft.undoStack).toHaveLength(0);

    const added = applyPeerLinkChangeToDraft(initial, 's-c', 's-a', 'connect');
    expect(added.changed).toBe(true);
    expect(computePeerLinkDeltaChanges(added.draft)).toEqual([
      {
        pairKey: 's-a::s-c',
        memberASessionId: 's-a',
        memberBSessionId: 's-c',
        action: 'connect',
      },
    ]);

    const netZero = applyPeerLinkChangeToDraft(added.draft, 's-a', 's-c', 'disconnect');
    expect(computePeerLinkDeltaChanges(netZero.draft)).toEqual([]);

    const undoneOnce = undoPeerLinkDraft(netZero.draft);
    expect(computePeerLinkDeltaChanges(undoneOnce)).toHaveLength(1);

    const undoneTwice = undoPeerLinkDraft(undoneOnce);
    expect(computePeerLinkDeltaChanges(undoneTwice)).toEqual([]);
    expect(undoneTwice.undoStack).toHaveLength(0);
  });

  it('rebases non-conflicting server updates while isolating same-pair concurrent conflicts', () => {
    const baseline = createPeerLinkDraft([
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', status: 'active', linkEpoch: 1 }),
    ]);
    const userEdited = applyPeerLinkChangeToDraft(baseline, 's-a', 's-c', 'connect').draft;

    const nonConflictingServer = [
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', status: 'active', linkEpoch: 1 }),
      makeLink({ memberASessionId: 's-b', memberBSessionId: 's-d', status: 'active', linkEpoch: 1, decisionSource: 'lead' }),
    ];
    const cleanCheck = detectPeerLinkConflicts({
      draft: userEdited,
      latestServerLinks: nonConflictingServer,
    });
    expect(cleanCheck.conflicts).toEqual([]);
    expect(isPairActiveInDraft(cleanCheck.nonConflictingRebasedDraft, 's-b', 's-d')).toBe(true);
    expect(computePeerLinkDeltaChanges(cleanCheck.nonConflictingRebasedDraft)).toEqual([
      {
        pairKey: 's-a::s-c',
        memberASessionId: 's-a',
        memberBSessionId: 's-c',
        action: 'connect',
      },
    ]);

    const conflictingServer = [
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', status: 'active', linkEpoch: 1 }),
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-c', status: 'disconnected', linkEpoch: 2, decisionSource: 'lead' }),
      makeLink({ memberASessionId: 's-b', memberBSessionId: 's-d', status: 'active', linkEpoch: 1, decisionSource: 'lead' }),
    ];
    const conflictCheck = detectPeerLinkConflicts({
      draft: userEdited,
      latestServerLinks: conflictingServer,
    });
    expect(conflictCheck.conflicts).toEqual([
      {
        pairKey: 's-a::s-c',
        memberASessionId: 's-a',
        memberBSessionId: 's-c',
        desiredAction: 'connect',
        baselineStatus: 'none',
        latestStatus: 'disconnected',
        latestDecisionSource: 'lead',
        latestLinkEpoch: 2,
      },
    ]);
    expect(isPairActiveInDraft(conflictCheck.nonConflictingRebasedDraft, 's-b', 's-d')).toBe(true);

    const overridden = adoptServerLinksKeepingDraftEdits(userEdited, conflictingServer);
    expect(isPairActiveInDraft(overridden, 's-b', 's-d')).toBe(true);
    expect(computePeerLinkDeltaChanges(overridden)).toEqual([
      {
        pairKey: 's-a::s-c',
        memberASessionId: 's-a',
        memberBSessionId: 's-c',
        action: 'connect',
      },
    ]);
  });

  it('computes pending disconnect impact across both directions without double-counting', () => {
    const liveQueue = makeLiveQueue({
      'm-1': {
        messageId: 'm-1',
        recipientSessionId: 's-b',
        senderSessionId: 's-a',
        position: 1,
        deliveryMode: 'queue',
        mergedMessageIds: [],
        held: false,
        consuming: true,
        editable: false,
        cancellable: false,
        mergeable: false,
      },
      'm-2': {
        messageId: 'm-2',
        recipientSessionId: 's-a',
        senderSessionId: 's-b',
        position: 2,
        deliveryMode: 'queue',
        mergedMessageIds: [],
        held: false,
        consuming: false,
        editable: true,
        cancellable: true,
        mergeable: true,
      },
    });
    const messages: OrcaBoardMessageSummary[] = [
      makeMessageSummary({
        id: 'm-1',
        senderSessionId: 's-a',
        recipientSessionId: 's-b',
        deliveryStatus: 'queued',
        summary: 'hello',
      }),
      makeMessageSummary({
        id: 'm-3',
        senderSessionId: 's-b',
        recipientSessionId: 's-a',
        deliveryStatus: 'pending',
        summary: 'pending reply',
      }),
      makeMessageSummary({
        id: 'm-4',
        senderSessionId: 's-a',
        recipientSessionId: 's-b',
        deliveryStatus: 'accepted',
        summary: 'done',
      }),
      makeMessageSummary({
        id: 'm-5',
        channelKind: 'lead_report',
        senderSessionId: 's-a',
        recipientSessionId: 's-b',
        messageKind: 'report',
        deliveryStatus: 'pending',
        summary: 'report',
      }),
    ];

    expect(
      computePairPendingDeliveryCount({
        memberASessionId: 's-b',
        memberBSessionId: 's-a',
        liveQueue,
        messages,
      }),
    ).toBe(1);

    const impacts = computeDisconnectImpact({
      changes: [
        { pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' },
        { pairKey: 's-a::s-c', memberASessionId: 's-a', memberBSessionId: 's-c', action: 'connect' },
      ],
      liveQueue,
      messages,
    });
    expect(impacts).toHaveLength(1);
    expect(impacts[0]).toMatchObject({
      pairKey: 's-a::s-b',
      pendingCount: 1,
      consumingCount: 1,
      messageIds: ['m-2'],
      consumingMessageIds: ['m-1'],
      incomplete: true,
      incompleteReason: 'unverified_pending',
    });
  });

  it('merges delta-only setTeamLinks links by pairKey without dropping untouched links and prunes voided local entries (B1)', () => {
    const existing = [
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', linkEpoch: 1 }),
      makeLink({ memberASessionId: 's-c', memberBSessionId: 's-d', linkEpoch: 2 }),
    ];
    const deltaReturned = [
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-c', linkEpoch: 1 }),
    ];
    const merged = mergeSavedServerLinks(existing, deltaReturned);
    expect(merged.map((l) => peerPairKey(l.memberASessionId, l.memberBSessionId))).toEqual([
      's-a::s-b',
      's-a::s-c',
      's-c::s-d',
    ]);

    const liveQueue = makeLiveQueue({
      'm-void': {
        messageId: 'm-void',
        recipientSessionId: 's-b',
        senderSessionId: 's-a',
        position: 0,
        deliveryMode: 'queue',
        mergedMessageIds: [],
        held: false,
        consuming: false,
        editable: true,
        cancellable: true,
        mergeable: true,
      },
      'm-keep': {
        messageId: 'm-keep',
        recipientSessionId: 's-d',
        senderSessionId: 's-c',
        position: 0,
        deliveryMode: 'queue',
        mergedMessageIds: [],
        held: false,
        consuming: false,
        editable: true,
        cancellable: true,
        mergeable: true,
      },
    });
    const pruned = pruneLocalStateAfterSave({
      liveQueue,
      messages: [
        makeMessageSummary({ id: 'm-void', senderSessionId: 's-a', recipientSessionId: 's-b', deliveryStatus: 'queued' }),
        makeMessageSummary({ id: 'm-keep', senderSessionId: 's-c', recipientSessionId: 's-d', deliveryStatus: 'queued' }),
      ],
      voidedMessageIds: ['m-void'],
    });
    expect(Object.keys(pruned.liveQueue?.queuedByMessageId ?? {})).toEqual(['m-keep']);
    expect(pruned.messages.find((m) => m.id === 'm-void')?.deliveryStatus).toBe('voided_disconnected');
    expect(pruned.messages.find((m) => m.id === 'm-keep')?.deliveryStatus).toBe('queued');
  });

  it('isolates per-pair undo across all 12 concurrent external connect/disconnect combinations (B2 / E7)', () => {
    for (const external of ['none', 'connect', 'disconnect'] as const) {
      for (const local of ['connect', 'disconnect'] as const) {
        for (const steps of [1, 2] as const) {
          const baseline = local === 'disconnect' ? [makeLink({ memberASessionId: 'A', memberBSessionId: 'B' })] : [];
          const prior = external === 'disconnect' ? [makeLink({ memberASessionId: 'C', memberBSessionId: 'D' })] : [];
          const changed = external === 'none'
            ? []
            : [makeLink({ memberASessionId: 'C', memberBSessionId: 'D', status: external === 'connect' ? 'active' : 'disconnected', linkEpoch: 2, decisionSource: 'lead' })];

          let draft = createPeerLinkDraft([...baseline, ...prior]);
          draft = applyPeerLinkChangeToDraft(draft, 'A', 'B', local).draft;
          if (steps === 2) {
            draft = applyPeerLinkChangeToDraft(draft, 'E', 'F', 'connect').draft;
          }
          const rebased = detectPeerLinkConflicts({ draft, latestServerLinks: [...baseline, ...changed] });
          expect(rebased.conflicts).toEqual([]);
          draft = rebased.nonConflictingRebasedDraft;

          for (let step = 1; step <= steps; step += 1) {
            draft = undoPeerLinkDraft(draft);
            const expectedDelta = steps === 2 && step === 1 ? [`A::B:${local}`] : [];
            expect(computePeerLinkDeltaChanges(draft).map((c) => `${c.pairKey}:${c.action}`)).toEqual(expectedDelta);
            expect(isPairActiveInDraft(draft, 'C', 'D')).toBe(external === 'connect');
          }
        }
      }
    }
  });

  it('enforces monotonic liveQueueSeq and syncEpoch acceptance (B3)', () => {
    const q1 = { ...makeLiveQueue({}), hostInstanceId: 'h1', syncEpoch: 1, liveQueueSeq: 1 };
    const q2 = { ...makeLiveQueue({}), hostInstanceId: 'h1', syncEpoch: 1, liveQueueSeq: 2 };
    const qEpoch2 = { ...makeLiveQueue({}), hostInstanceId: 'h1', syncEpoch: 2, liveQueueSeq: 1 };
    expect(shouldAcceptLiveQueueOverlay(null, q2)).toBe(true);
    expect(shouldAcceptLiveQueueOverlay({ hostInstanceId: 'h1', syncEpoch: 1, liveQueueSeq: 2 }, q1)).toBe(false);
    expect(shouldAcceptLiveQueueOverlay({ hostInstanceId: 'h1', syncEpoch: 1, liveQueueSeq: 2 }, q2)).toBe(true);
    expect(shouldAcceptLiveQueueOverlay({ hostInstanceId: 'h1', syncEpoch: 1, liveQueueSeq: 2 }, qEpoch2)).toBe(true);
    expect(shouldAcceptLiveQueueOverlay({ hostInstanceId: 'h1', syncEpoch: 2, liveQueueSeq: 1 }, q2)).toBe(false);
  });

  it('handles held plain, steer-fallback, active steer, cancelled stale, and bounded paging for unrestored queues (B4)', async () => {
    const restoredLiveQueue: OrcaBoardLiveQueueOverlay = {
      ...makeLiveQueue({
        'm-held-plain': {
          messageId: 'm-held-plain',
          recipientSessionId: 's-b',
          senderSessionId: 's-a',
          position: 0,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: true,
          consuming: false,
          editable: false,
          cancellable: false,
          mergeable: false,
        },
        'm-steer-active': {
          messageId: 'm-steer-active',
          recipientSessionId: 's-a',
          senderSessionId: 's-b',
          position: 0,
          deliveryMode: 'steer',
          mergedMessageIds: [],
          held: false,
          consuming: false,
          editable: true,
          cancellable: true,
          mergeable: true,
        },
        'm-cancelled-stale': {
          messageId: 'm-cancelled-stale',
          recipientSessionId: 's-b',
          senderSessionId: 's-a',
          position: 1,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: false,
          consuming: false,
          editable: true,
          cancellable: true,
          mergeable: true,
        },
        'm-uncertain-held': {
          messageId: 'm-uncertain-held',
          recipientSessionId: 's-b',
          senderSessionId: 's-a',
          position: 2,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: true,
          consuming: false,
          editable: false,
          cancellable: false,
          mergeable: false,
        },
      }),
      queueRestoredBySession: { 's-a': true, 's-b': true },
    };
    const impact = computePairDisconnectImpact({
      memberASessionId: 's-a',
      memberBSessionId: 's-b',
      liveQueue: restoredLiveQueue,
      messages: [
        makeMessageSummary({ id: 'm-held-plain', senderSessionId: 's-a', recipientSessionId: 's-b', deliveryStatus: 'queued' }),
        makeMessageSummary({ id: 'm-steer-active', senderSessionId: 's-b', recipientSessionId: 's-a', deliveryStatus: 'queued' }),
        makeMessageSummary({ id: 'm-cancelled-stale', senderSessionId: 's-a', recipientSessionId: 's-b', deliveryStatus: 'cancelled' }),
        makeMessageSummary({ id: 'm-uncertain-held', senderSessionId: 's-a', recipientSessionId: 's-b', deliveryStatus: 'uncertain' }),
        makeMessageSummary({ id: 'm-pending-orphan', senderSessionId: 's-a', recipientSessionId: 's-b', deliveryStatus: 'pending' }),
      ],
      hasMore: false,
    });
    expect(impact).toMatchObject({
      pendingCount: 1,
      consumingCount: 0,
      messageIds: ['m-held-plain'],
      incomplete: false,
    });

    const unrestoredQueue: OrcaBoardLiveQueueOverlay = {
      ...makeLiveQueue({}),
      queueRestoredBySession: { 's-a': true, 's-b': false },
    };
    const cursor1: OrcaBoardPageCursor = { createdAt: 1000, id: 'm-fill' };
    const paged = await collectDisconnectImpactsWithBoundedPaging({
      changes: [{ pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' }],
      liveQueue: unrestoredQueue,
      messages: [],
      hasMore: true,
      nextBeforeCursor: cursor1,
      fetchOlderPage: async () => ({
        ok: true,
        messages: [
          makeMessageSummary({ id: 'm-old-1', senderSessionId: 's-a', recipientSessionId: 's-b', deliveryStatus: 'queued' }),
        ],
        hasMore: false,
        nextBeforeCursor: null,
      }),
    });
    expect(paged.impacts[0]).toMatchObject({
      pendingCount: 1,
      messageIds: ['m-old-1'],
      incomplete: false,
    });
  });

  it('prunes only invalid archived endpoints while preserving valid draft changes and undo entries (E8)', () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeExistingMember('w1', 'A'),
        makeExistingMember('w3', 'C'),
        makeExistingMember('w4', 'D'),
      ],
      existingNames: new Map(),
      devices: [],
      localDeviceName: 'Local Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });
    let draft = createPeerLinkDraft([]);
    draft = applyPeerLinkChangeToDraft(draft, 'session-w1', 'session-archived', 'connect').draft;
    draft = applyPeerLinkChangeToDraft(draft, 'session-w3', 'session-w4', 'connect').draft;

    const pruned = pruneInvalidDraftChanges(draft, members);
    expect(pruned.prunedPairKeys).toEqual(['session-archived::session-w1']);
    expect(computePeerLinkDeltaChanges(pruned.draft).map((c) => c.pairKey)).toEqual(['session-w3::session-w4']);
    expect(pruned.draft.undoStack).toHaveLength(1);
    const afterUndo = undoPeerLinkDraft(pruned.draft);
    expect(computePeerLinkDeltaChanges(afterUndo)).toEqual([]);
  });

  it('detects missing or unconnectable endpoints before submit', () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeExistingMember('w1', 'A'),
        makeExistingMember('w2', 'RemoteB', { executionDeviceId: 'dev-1', isRemoteExecution: true }),
      ],
      existingNames: new Map(),
      devices: [{ deviceId: 'dev-1', name: 'Mac Mini', platform: 'darwin', online: true, supported: true }],
      localDeviceName: 'Local Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });

    const invalid = detectInvalidDraftEndpoints(
      [
        { pairKey: 'session-w1::session-w2', memberASessionId: 'session-w1', memberBSessionId: 'session-w2', action: 'connect' },
        { pairKey: 'session-w1::session-gone', memberASessionId: 'session-w1', memberBSessionId: 'session-gone', action: 'disconnect' },
        { pairKey: 'session-w1::session-w2', memberASessionId: 'session-w1', memberBSessionId: 'session-w2', action: 'disconnect' },
      ],
      members,
    );
    expect(invalid.map((c) => `${c.pairKey}:${c.action}`)).toEqual([
      'session-w1::session-w2:connect',
      'session-w1::session-gone:disconnect',
    ]);
  });

  it('prunes stale undo entries for same-pair net-zero rebase and conflict-override adopt while preserving other pairs (M2)', () => {
    let netZero = createPeerLinkDraft([]);
    netZero = applyPeerLinkChangeToDraft(netZero, 's-a', 's-b', 'connect').draft;
    netZero = applyPeerLinkChangeToDraft(netZero, 's-c', 's-d', 'connect').draft;
    netZero = applyPeerLinkChangeToDraft(netZero, 's-a', 's-b', 'disconnect').draft;
    const rebased = detectPeerLinkConflicts({
      draft: netZero,
      latestServerLinks: [makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', decisionSource: 'lead', linkEpoch: 2 })],
    });
    expect(rebased.conflicts).toEqual([]);
    const afterUndoCD = undoPeerLinkDraft(rebased.nonConflictingRebasedDraft);
    expect(computePeerLinkDeltaChanges(afterUndoCD)).toEqual([]);
    expect(isPairActiveInDraft(afterUndoCD, 's-a', 's-b')).toBe(true);
    const afterExtraUndo = undoPeerLinkDraft(afterUndoCD);
    expect(computePeerLinkDeltaChanges(afterExtraUndo)).toEqual([]);
    expect(isPairActiveInDraft(afterExtraUndo, 's-a', 's-b')).toBe(true);

    let overrideSynced = createPeerLinkDraft([]);
    overrideSynced = applyPeerLinkChangeToDraft(overrideSynced, 's-a', 's-b', 'connect').draft;
    overrideSynced = applyPeerLinkChangeToDraft(overrideSynced, 's-b', 's-c', 'connect').draft;
    const adoptedSynced = adoptServerLinksKeepingDraftEdits(overrideSynced, [
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', decisionSource: 'lead', linkEpoch: 2 }),
    ]);
    const syncedUndo1 = undoPeerLinkDraft(adoptedSynced);
    expect(computePeerLinkDeltaChanges(syncedUndo1)).toEqual([]);
    const syncedUndo2 = undoPeerLinkDraft(syncedUndo1);
    expect(computePeerLinkDeltaChanges(syncedUndo2)).toEqual([]);
    expect(isPairActiveInDraft(syncedUndo2, 's-a', 's-b')).toBe(true);

    let overridePending = createPeerLinkDraft([makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', linkEpoch: 1 })]);
    overridePending = applyPeerLinkChangeToDraft(overridePending, 's-a', 's-b', 'disconnect').draft;
    overridePending = applyPeerLinkChangeToDraft(overridePending, 's-b', 's-c', 'connect').draft;
    const adoptedPending = adoptServerLinksKeepingDraftEdits(overridePending, [
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', decisionSource: 'lead', linkEpoch: 3 }),
    ]);
    const pendingUndo1 = undoPeerLinkDraft(adoptedPending);
    expect(computePeerLinkDeltaChanges(pendingUndo1).map((c) => `${c.pairKey}:${c.action}`)).toEqual(['s-a::s-b:disconnect']);
    const pendingUndo2 = undoPeerLinkDraft(pendingUndo1);
    expect(computePeerLinkDeltaChanges(pendingUndo2)).toEqual([]);
    expect(isPairActiveInDraft(pendingUndo2, 's-a', 's-b')).toBe(true);
  });

  it('builds exact impacts from server disconnectPreviewByPair, preconditions, and scope/capability checks', () => {
    const abLink = makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', status: 'active', linkEpoch: 3, decisionSource: 'lead' });
    const previewByPair = {
      's-a::s-b': {
        pairKey: 's-a::s-b',
        memberASessionId: 's-a',
        memberBSessionId: 's-b',
        voidableMessageIds: ['m-2', 'm-1'],
        uncertainMessageIds: ['m-unc'],
        inFlightMessageIds: ['m-fly'],
      },
      's-c::s-d': {
        pairKey: 's-c::s-d',
        memberASessionId: 's-c',
        memberBSessionId: 's-d',
        voidableMessageIds: [],
        uncertainMessageIds: [],
        inFlightMessageIds: [],
      },
    };
    const impacts = buildDisconnectImpactsFromPreview({
      changes: [
        { pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' },
        { pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' },
        { pairKey: 's-a::s-c', memberASessionId: 's-a', memberBSessionId: 's-c', action: 'connect' },
      ],
      disconnectPreviewByPair: previewByPair,
      latestLinksByPair: indexLinksByPair([abLink]),
    });
    expect(impacts).toEqual([
      {
        pairKey: 's-a::s-b',
        memberASessionId: 's-a',
        memberBSessionId: 's-b',
        pendingCount: 2,
        consumingCount: 1,
        uncertainCount: 1,
        messageIds: ['m-1', 'm-2'],
        consumingMessageIds: ['m-fly'],
        uncertainMessageIds: ['m-unc'],
        incomplete: false,
      },
    ]);
    expect(buildDisconnectImpactSignature(impacts)).toContain('m-unc');

    const missingPreviewImpacts = buildDisconnectImpactsFromPreview({
      changes: [{ pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' }],
      disconnectPreviewByPair: null,
    });
    expect(missingPreviewImpacts[0]).toMatchObject({
      incomplete: true,
      incompleteReason: 'preview_unavailable',
    });

    const preconditioned = buildPreconditionedLinkChanges({
      changes: [
        { pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' },
        { pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' },
        { pairKey: 's-a::s-c', memberASessionId: 's-a', memberBSessionId: 's-c', action: 'connect' },
      ],
      baselineByPair: indexLinksByPair([abLink, makeLink({ memberASessionId: 's-c', memberBSessionId: 's-d', linkEpoch: 1 })]),
      disconnectPreviewByPair: previewByPair,
    });
    expect(preconditioned).toEqual([
      {
        memberASessionId: 's-a',
        memberBSessionId: 's-b',
        action: 'disconnect',
        expectedLink: { status: 'active', linkEpoch: 3, decisionSource: 'lead' },
        expectedVoidableMessageIds: ['m-1', 'm-2'],
        expectedUncertainMessageIds: ['m-unc'],
      },
      {
        memberASessionId: 's-c',
        memberBSessionId: 's-d',
        action: 'disconnect',
        expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
        expectedVoidableMessageIds: [],
        expectedUncertainMessageIds: [],
      },
      {
        memberASessionId: 's-a',
        memberBSessionId: 's-c',
        action: 'connect',
        expectedLink: { status: 'none', linkEpoch: 0, decisionSource: null },
      },
    ]);

    const cursor = {
      accountScopeId: 'acct-1',
      hostInstanceId: 'host-1',
      dbInstanceId: 'db-1',
      syncEpoch: 1,
      teamId: 'team-1',
      teamCreatedAt: 1000,
      callerSessionId: 'lead-1',
      callerRole: 'lead' as const,
      channelKind: 'peer' as const,
      boardEpoch: 1,
      afterSeq: 1,
    };
    expect(hasSnapshotDisconnectPreviewCapability({
      response: { cursor, disconnectPreviewByPair: previewByPair },
      expectedTeamId: 'team-1',
      expectedLeadSessionId: 'lead-1',
    })).toBe(true);
    expect(hasSnapshotDisconnectPreviewCapability({
      response: { cursor },
      expectedTeamId: 'team-1',
      expectedLeadSessionId: 'lead-1',
    })).toBe(false);
    expect(sameSnapshotScopeIdentity(
      { accountScopeId: 'acct-1', hostInstanceId: 'host-1', dbInstanceId: 'db-1', teamId: 'team-1', teamCreatedAt: 1000 },
      { accountScopeId: 'acct-1', hostInstanceId: 'host-2', dbInstanceId: 'db-1', teamId: 'team-1', teamCreatedAt: 1000 },
    )).toBe(false);
  });

  it('resolves peer orchestration entry eligibility accurately across local, explicit self ID, remote, loading, and feature-off states', () => {
    const base = {
      peerCollabEffectiveEnabled: true,
      existingTeamId: 'team-1',
      existingLeadSessionId: 'lead-1',
      showingProgress: false,
      existingMemberCount: 2,
      leadComputerName: 'Office Mac',
    };
    expect(resolvePeerOrchestrationEntryEligibility({ ...base, peerCollabEffectiveEnabled: false })).toEqual({ status: 'hidden' });
    expect(resolvePeerOrchestrationEntryEligibility({ ...base, existingMemberHostId: undefined, leadComputerIsCurrent: true })).toEqual({ status: 'allowed' });
    expect(resolvePeerOrchestrationEntryEligibility({
      ...base,
      existingMemberHostId: 'dev-self',
      authDeviceId: 'dev-self',
      leadComputerIsCurrent: false,
    })).toEqual({ status: 'allowed' });
    expect(resolvePeerOrchestrationEntryEligibility({
      ...base,
      existingMemberHostId: 'dev-self',
      authDeviceId: null,
      deviceDirectory: [{ deviceId: 'dev-self', isSelf: true }],
      leadComputerIsCurrent: false,
    })).toEqual({ status: 'allowed' });
    expect(resolvePeerOrchestrationEntryEligibility({
      ...base,
      existingMemberHostId: 'dev-office',
      authDeviceId: 'dev-self',
      leadComputerIsCurrent: false,
    })).toEqual({ status: 'remote_lead', leadComputerName: 'Office Mac' });
    expect(resolvePeerOrchestrationEntryEligibility({
      ...base,
      existingMemberHostId: 'dev-self',
      authDeviceId: null,
      deviceDirectory: null,
      devicesReady: false,
      leadComputerIsCurrent: false,
    })).toEqual({ status: 'resolving' });
    expect(resolvePeerOrchestrationEntryEligibility({
      ...base,
      existingMemberHostId: undefined,
      leadComputerIsCurrent: true,
      sshRemote: true,
    })).toEqual({ status: 'unsupported_ssh' });
    expect(resolvePeerOrchestrationEntryEligibility({
      ...base,
      existingMemberHostId: 'dev-self',
      authDeviceId: 'dev-self',
      leadComputerIsCurrent: true,
      sshRemote: true,
    })).toEqual({ status: 'unsupported_ssh' });
    expect(resolvePeerOrchestrationEntryEligibility({
      ...base,
      existingMemberHostId: 'dev-office',
      authDeviceId: 'dev-self',
      leadComputerIsCurrent: false,
      sshRemote: true,
    })).toEqual({ status: 'remote_lead', leadComputerName: 'Office Mac' });
  });

  it('marks per-pair QUEUE_EVIDENCE_UNAVAILABLE incomplete, throws fail-closed on unavailable preconditions, and computes N5 Lead ownership upgrades', () => {
    const abLink = makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', status: 'active', linkEpoch: 2, decisionSource: 'user' });
    const cdLink = makeLink({ memberASessionId: 's-c', memberBSessionId: 's-d', status: 'active', linkEpoch: 1, decisionSource: 'user' });
    const previewByPair = {
      's-a::s-b': {
        pairKey: 's-a::s-b',
        memberASessionId: 's-a',
        memberBSessionId: 's-b',
        voidableMessageIds: ['m-1'],
        uncertainMessageIds: [],
        inFlightMessageIds: [],
      },
      's-c::s-d': {
        pairKey: 's-c::s-d',
        memberASessionId: 's-c',
        memberBSessionId: 's-d',
        voidableMessageIds: [],
        uncertainMessageIds: [],
        inFlightMessageIds: [],
        unavailableReason: 'QUEUE_EVIDENCE_UNAVAILABLE' as const,
      },
    };
    const impacts = buildDisconnectImpactsFromPreview({
      changes: [
        { pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' },
        { pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' },
      ],
      disconnectPreviewByPair: previewByPair,
      latestLinksByPair: indexLinksByPair([abLink, cdLink]),
    });
    expect(impacts[0]).toMatchObject({ pairKey: 's-a::s-b', pendingCount: 1, incomplete: false });
    expect(impacts[1]).toMatchObject({
      pairKey: 's-c::s-d',
      pendingCount: 0,
      incomplete: true,
      incompleteReason: 'queue_evidence_unavailable',
    });
    expect(() =>
      buildPreconditionedLinkChanges({
        changes: [{ pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' }],
        baselineByPair: indexLinksByPair([cdLink]),
        disconnectPreviewByPair: previewByPair,
      }),
    ).toThrow(/Disconnect preview unavailable/);

    const leadDisconnected = makeLink({
      memberASessionId: 's-c',
      memberBSessionId: 's-d',
      status: 'disconnected',
      linkEpoch: 4,
      decisionSource: 'lead',
    });
    const leadActive = makeLink({
      memberASessionId: 's-a',
      memberBSessionId: 's-b',
      status: 'active',
      linkEpoch: 3,
      decisionSource: 'lead',
    });
    const userActive = makeLink({
      memberASessionId: 's-a',
      memberBSessionId: 's-c',
      status: 'active',
      linkEpoch: 1,
      decisionSource: 'user',
    });
    const upgrades = computeOverrideOwnershipUpgradeChanges({
      conflicts: [
        {
          pairKey: 's-a::s-b',
          memberASessionId: 's-a',
          memberBSessionId: 's-b',
          desiredAction: 'connect',
          baselineStatus: 'none',
          latestStatus: 'active',
          latestDecisionSource: 'lead',
          latestLinkEpoch: 3,
        },
        {
          pairKey: 's-c::s-d',
          memberASessionId: 's-c',
          memberBSessionId: 's-d',
          desiredAction: 'disconnect',
          baselineStatus: 'active',
          latestStatus: 'disconnected',
          latestDecisionSource: 'lead',
          latestLinkEpoch: 4,
        },
        {
          pairKey: 's-a::s-c',
          memberASessionId: 's-a',
          memberBSessionId: 's-c',
          desiredAction: 'connect',
          baselineStatus: 'none',
          latestStatus: 'active',
          latestDecisionSource: 'user',
          latestLinkEpoch: 1,
        },
      ],
      latestServerLinks: [leadActive, leadDisconnected, userActive],
    });
    expect(upgrades).toEqual([
      { pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' },
      { pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' },
    ]);
    const merged = mergePeerLinkChanges(
      [{ pairKey: 's-b::s-c', memberASessionId: 's-b', memberBSessionId: 's-c', action: 'connect' }],
      upgrades,
    );
    expect(merged.map((c) => c.pairKey)).toEqual(['s-a::s-b', 's-b::s-c', 's-c::s-d']);

    const sameStatusDisconnectedPrecond = buildPreconditionedLinkChanges({
      changes: [{ pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' }],
      baselineByPair: indexLinksByPair([leadDisconnected]),
      disconnectPreviewByPair: {},
    });
    expect(sameStatusDisconnectedPrecond).toEqual([
      {
        memberASessionId: 's-c',
        memberBSessionId: 's-d',
        action: 'disconnect',
        expectedLink: { status: 'disconnected', linkEpoch: 4, decisionSource: 'lead' },
        expectedVoidableMessageIds: [],
        expectedUncertainMessageIds: [],
      },
    ]);
  });

  it('separates effective, saved, pending-add, and pending-remove peer relations on same-total member swaps and classifies same-state Lead overrides accurately', () => {
    let draft = createPeerLinkDraft([
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', linkEpoch: 1 }),
      makeLink({ memberASessionId: 's-a', memberBSessionId: 's-c', linkEpoch: 1 }),
    ]);
    draft = applyPeerLinkChangeToDraft(draft, 's-a', 's-d', 'connect').draft;
    draft = applyPeerLinkChangeToDraft(draft, 's-a', 's-b', 'disconnect').draft;

    expect(getPairVisualState(draft, 's-a', 's-b')).toBe('pending_remove');
    expect(getPairVisualState(draft, 's-a', 's-c')).toBe('saved');
    expect(getPairVisualState(draft, 's-a', 's-d')).toBe('pending_add');
    expect(getPairVisualState(draft, 's-b', 's-c')).toBe('none');

    const validIds = new Set(['s-a', 's-b', 's-c', 's-d']);
    expect(summarizeMemberPeerRelations(draft, 's-a', validIds)).toEqual({
      effectivePeers: ['s-b', 's-c'],
      savedPeers: ['s-c'],
      pendingAddPeers: ['s-d'],
      pendingRemovePeers: ['s-b'],
      visibleWirePeers: ['s-b', 's-c', 's-d'],
    });
    expect(summarizeMemberPeerRelations(draft, 's-b', validIds)).toEqual({
      effectivePeers: ['s-a'],
      savedPeers: [],
      pendingAddPeers: [],
      pendingRemovePeers: ['s-a'],
      visibleWirePeers: ['s-a'],
    });
    expect(summarizeMemberPeerRelations(draft, 's-d', validIds)).toEqual({
      effectivePeers: [],
      savedPeers: [],
      pendingAddPeers: ['s-a'],
      pendingRemovePeers: [],
      visibleWirePeers: ['s-a'],
    });

    const leadActive = makeLink({ memberASessionId: 's-a', memberBSessionId: 's-b', status: 'active', linkEpoch: 2, decisionSource: 'lead' });
    const leadDisconnected = makeLink({ memberASessionId: 's-c', memberBSessionId: 's-d', status: 'disconnected', linkEpoch: 3, decisionSource: 'lead' });
    const baselineByPair = indexLinksByPair([leadActive, leadDisconnected]);

    expect(classifyPeerLinkSaveChangeKind({
      change: { pairKey: 's-a::s-d', memberASessionId: 's-a', memberBSessionId: 's-d', action: 'connect' },
      baselineByPair,
    })).toBe('add');
    expect(classifyPeerLinkSaveChangeKind({
      change: { pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' },
      baselineByPair,
    })).toBe('disconnect');
    expect(classifyPeerLinkSaveChangeKind({
      change: { pairKey: 's-a::s-b', memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' },
      baselineByPair,
      overrideUpgradeKeys: new Set(['s-a::s-b']),
    })).toBe('keep_connected_user_override');
    expect(classifyPeerLinkSaveChangeKind({
      change: { pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' },
      baselineByPair,
      overrideUpgradeKeys: new Set(['s-c::s-d']),
    })).toBe('keep_disconnected_user_override');

    const impacts = buildDisconnectImpactsFromPreview({
      changes: [
        { pairKey: 's-c::s-d', memberASessionId: 's-c', memberBSessionId: 's-d', action: 'disconnect' },
      ],
      disconnectPreviewByPair: {},
      latestLinksByPair: baselineByPair,
    });
    expect(impacts).toEqual([]);
  });
});
