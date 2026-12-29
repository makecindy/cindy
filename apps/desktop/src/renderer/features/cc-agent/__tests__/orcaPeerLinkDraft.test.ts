import { describe, expect, it } from 'vitest';
import type {
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
} from '@cindy/maker-shared/orca-peer-board-sync';
import {
  adoptServerLinksKeepingDraftEdits,
  applyPeerLinkChangeToDraft,
  buildPeerLinkMembers,
  canonicalPeerPair,
  computeDisconnectImpact,
  computePairPendingDeliveryCount,
  computePeerLinkDeltaChanges,
  createPeerLinkDraft,
  detectInvalidDraftEndpoints,
  detectPeerLinkConflicts,
  formatMemberWithDisambiguator,
  groupPeerLinkMembersByDevice,
  isPairActiveInDraft,
  listConnectedPeers,
  parsePeerPairKey,
  peerPairKey,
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
    ).toBe(3);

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
      pendingCount: 3,
      consumingCount: 1,
    });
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
});
