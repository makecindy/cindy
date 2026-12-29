import type {
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
} from '@cindy/maker-shared/orca-peer-board-sync';
import type { BotAvatarProps } from '@/features/bots/BotAvatar';
import type { WorkerTeamDevice, WorkerTeamExistingMember } from './workerTeamDraft';

export type PeerLinkAction = 'connect' | 'disconnect';

export interface PeerLinkChange {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  action: PeerLinkAction;
}

export interface PeerLinkMemberInfo {
  workerId: string;
  sessionId: string;
  displayName: string;
  projectLabel?: string;
  projectPath?: string;
  disambiguator?: string;
  worktreeBranch?: string;
  executionDeviceId: string | null;
  deviceName: string;
  devicePlatform: string | null;
  isRemote: boolean;
  connectable: boolean;
  unconnectableReason?: 'remote_device' | 'missing_session';
  hasDuplicateName: boolean;
  avatar?: BotAvatarProps['bot'];
}

export interface PeerLinkDeviceGroup {
  deviceId: string | null;
  name: string;
  platform: string | null;
  isRemote: boolean;
  members: readonly PeerLinkMemberInfo[];
}

export interface PeerLinkDraftState {
  baselineByPair: Readonly<Record<string, OrcaBoardLinkView>>;
  activePairs: ReadonlySet<string>;
  undoStack: readonly (readonly string[])[];
}

export interface PeerLinkConflict {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  desiredAction: PeerLinkAction;
  baselineStatus: 'active' | 'disconnected' | 'none';
  latestStatus: 'active' | 'disconnected' | 'none';
  latestDecisionSource: 'user' | 'lead' | null;
  latestLinkEpoch: number;
}

export interface PeerDisconnectImpact {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  pendingCount: number;
  consumingCount: number;
  messageIds: readonly string[];
}

export function canonicalPeerPair(a: string, b: string): [string, string] | null {
  const left = a.trim();
  const right = b.trim();
  if (!left || !right || left === right) return null;
  return left < right ? [left, right] : [right, left];
}

export function peerPairKey(a: string, b: string): string | null {
  const pair = canonicalPeerPair(a, b);
  return pair ? `${pair[0]}::${pair[1]}` : null;
}

export function parsePeerPairKey(pairKey: string): [string, string] | null {
  const separatorIndex = pairKey.indexOf('::');
  if (separatorIndex <= 0) return null;
  const left = pairKey.slice(0, separatorIndex);
  const right = pairKey.slice(separatorIndex + 2);
  return canonicalPeerPair(left, right);
}

function compactDirectoryContext(projectPath: string | undefined): string | undefined {
  if (!projectPath) return undefined;
  const normalized = projectPath.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[0] || undefined;
}

export function buildPeerLinkMembers(params: {
  existingMembers: readonly WorkerTeamExistingMember[];
  existingNames: ReadonlyMap<string, string>;
  devices: readonly WorkerTeamDevice[];
  localDeviceName: string;
  localPlatform: string | null;
  unknownDeviceName: string;
}): PeerLinkMemberInfo[] {
  const deviceById = new Map(params.devices.map((device) => [device.deviceId, device]));
  const nameCounts = new Map<string, number>();
  const resolvedNames = params.existingMembers.map((member) => {
    const label = params.existingNames.get(member.id) ?? member.name;
    nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
    return label;
  });

  const duplicateNameProjectCounts = new Map<string, number>();
  params.existingMembers.forEach((member, index) => {
    const displayName = resolvedNames[index]!;
    if ((nameCounts.get(displayName) ?? 0) > 1) {
      const key = `${displayName}::${member.projectLabel ?? ''}`;
      duplicateNameProjectCounts.set(key, (duplicateNameProjectCounts.get(key) ?? 0) + 1);
    }
  });

  return params.existingMembers.map((member, index) => {
    const displayName = resolvedNames[index]!;
    const hasDuplicateName = (nameCounts.get(displayName) ?? 0) > 1;
    const isRemote = Boolean(member.isRemoteExecution || member.executionDeviceId !== null);
    const device = member.executionDeviceId ? deviceById.get(member.executionDeviceId) : undefined;
    const deviceName = member.executionDeviceId
      ? (device?.name ?? params.unknownDeviceName)
      : params.localDeviceName;
    const devicePlatform = member.executionDeviceId
      ? (device?.platform ?? null)
      : params.localPlatform;
    const sessionId = typeof member.sessionId === 'string' && member.sessionId.trim().length > 0
      ? member.sessionId.trim()
      : '';
    const unconnectableReason = isRemote
      ? 'remote_device'
      : !sessionId
        ? 'missing_session'
        : undefined;

    let disambiguator: string | undefined;
    if (hasDuplicateName) {
      const sameProjectCount = duplicateNameProjectCounts.get(`${displayName}::${member.projectLabel ?? ''}`) ?? 0;
      if (member.worktreeBranch && sameProjectCount > 1) {
        disambiguator = member.worktreeBranch;
      } else if (sameProjectCount > 1 && member.projectPath) {
        disambiguator = compactDirectoryContext(member.projectPath);
      } else if (member.projectLabel) {
        disambiguator = member.projectLabel;
      } else if (member.projectPath) {
        disambiguator = compactDirectoryContext(member.projectPath);
      } else {
        disambiguator = `#${index + 1}`;
      }
    }

    return {
      workerId: member.id,
      sessionId: sessionId || member.id,
      displayName,
      projectLabel: member.projectLabel,
      projectPath: member.projectPath,
      disambiguator,
      worktreeBranch: member.worktreeBranch,
      executionDeviceId: member.executionDeviceId,
      deviceName,
      devicePlatform,
      isRemote,
      connectable: unconnectableReason === undefined,
      unconnectableReason,
      hasDuplicateName,
      avatar: member.avatar,
    };
  });
}

export function groupPeerLinkMembersByDevice(
  members: readonly PeerLinkMemberInfo[],
  localDeviceName: string,
  localPlatform: string | null,
): PeerLinkDeviceGroup[] {
  const localMembers = members.filter((member) => !member.isRemote);
  const remoteGroups = new Map<string, PeerLinkDeviceGroup>();
  for (const member of members) {
    if (!member.isRemote) continue;
    const key = member.executionDeviceId ?? `remote:${member.deviceName}`;
    const existing = remoteGroups.get(key);
    if (existing) {
      remoteGroups.set(key, { ...existing, members: [...existing.members, member] });
    } else {
      remoteGroups.set(key, {
        deviceId: member.executionDeviceId,
        name: member.deviceName,
        platform: member.devicePlatform,
        isRemote: true,
        members: [member],
      });
    }
  }
  const groups: PeerLinkDeviceGroup[] = [];
  if (localMembers.length > 0 || remoteGroups.size === 0) {
    groups.push({
      deviceId: null,
      name: localDeviceName,
      platform: localPlatform,
      isRemote: false,
      members: localMembers,
    });
  }
  groups.push(...remoteGroups.values());
  return groups;
}

export function indexLinksByPair(
  links: readonly OrcaBoardLinkView[],
): Record<string, OrcaBoardLinkView> {
  const indexed: Record<string, OrcaBoardLinkView> = {};
  for (const link of links) {
    const key = peerPairKey(link.memberASessionId, link.memberBSessionId);
    if (!key) continue;
    const prev = indexed[key];
    if (!prev || link.linkEpoch >= prev.linkEpoch) {
      indexed[key] = link;
    }
  }
  return indexed;
}

export function createPeerLinkDraft(links: readonly OrcaBoardLinkView[]): PeerLinkDraftState {
  const baselineByPair = indexLinksByPair(links);
  const activePairs = new Set<string>();
  for (const [key, link] of Object.entries(baselineByPair)) {
    if (link.status === 'active') activePairs.add(key);
  }
  return {
    baselineByPair,
    activePairs,
    undoStack: [],
  };
}

export function isPairActiveInDraft(draft: PeerLinkDraftState, a: string, b: string): boolean {
  const key = peerPairKey(a, b);
  return key !== null && draft.activePairs.has(key);
}

export function listConnectedPeers(
  draft: PeerLinkDraftState,
  sessionId: string,
  validSessionIds?: ReadonlySet<string>,
): string[] {
  const peers: string[] = [];
  for (const key of draft.activePairs) {
    const pair = parsePeerPairKey(key);
    if (!pair) continue;
    if (pair[0] === sessionId && (!validSessionIds || validSessionIds.has(pair[1]))) {
      peers.push(pair[1]);
    } else if (pair[1] === sessionId && (!validSessionIds || validSessionIds.has(pair[0]))) {
      peers.push(pair[0]);
    }
  }
  return peers.sort();
}

export function applyPeerLinkChangeToDraft(
  draft: PeerLinkDraftState,
  a: string,
  b: string,
  action: PeerLinkAction,
): { draft: PeerLinkDraftState; changed: boolean } {
  const key = peerPairKey(a, b);
  if (!key) return { draft, changed: false };
  const currentlyActive = draft.activePairs.has(key);
  if (action === 'connect' && currentlyActive) return { draft, changed: false };
  if (action === 'disconnect' && !currentlyActive) return { draft, changed: false };
  const nextActive = new Set(draft.activePairs);
  if (action === 'connect') nextActive.add(key);
  else nextActive.delete(key);
  return {
    changed: true,
    draft: {
      baselineByPair: draft.baselineByPair,
      activePairs: nextActive,
      undoStack: [...draft.undoStack, [...draft.activePairs]],
    },
  };
}

export function undoPeerLinkDraft(draft: PeerLinkDraftState): PeerLinkDraftState {
  if (draft.undoStack.length === 0) return draft;
  const previous = draft.undoStack[draft.undoStack.length - 1]!;
  return {
    baselineByPair: draft.baselineByPair,
    activePairs: new Set(previous),
    undoStack: draft.undoStack.slice(0, -1),
  };
}

export function computePeerLinkDeltaChanges(draft: PeerLinkDraftState): PeerLinkChange[] {
  const allKeys = new Set<string>([
    ...Object.keys(draft.baselineByPair),
    ...draft.activePairs,
  ]);
  const changes: PeerLinkChange[] = [];
  for (const key of [...allKeys].sort()) {
    const pair = parsePeerPairKey(key);
    if (!pair) continue;
    const baselineActive = draft.baselineByPair[key]?.status === 'active';
    const desiredActive = draft.activePairs.has(key);
    if (baselineActive === desiredActive) continue;
    changes.push({
      pairKey: key,
      memberASessionId: pair[0],
      memberBSessionId: pair[1],
      action: desiredActive ? 'connect' : 'disconnect',
    });
  }
  return changes;
}

export function detectPeerLinkConflicts(params: {
  draft: PeerLinkDraftState;
  latestServerLinks: readonly OrcaBoardLinkView[];
}): {
  conflicts: PeerLinkConflict[];
  nonConflictingRebasedDraft: PeerLinkDraftState;
} {
  const deltaChanges = computePeerLinkDeltaChanges(params.draft);
  const editedKeys = new Set(deltaChanges.map((change) => change.pairKey));
  const latestByPair = indexLinksByPair(params.latestServerLinks);
  const conflicts: PeerLinkConflict[] = [];

  for (const change of deltaChanges) {
    const baseline = params.draft.baselineByPair[change.pairKey];
    const latest = latestByPair[change.pairKey];
    const baselineStatus = baseline ? baseline.status : 'none';
    const latestStatus = latest ? latest.status : 'none';
    const baselineEpoch = baseline ? baseline.linkEpoch : 0;
    const latestEpoch = latest ? latest.linkEpoch : 0;
    const baselineSource = baseline ? baseline.decisionSource : null;
    const latestSource = latest ? latest.decisionSource : null;

    if (
      baselineStatus !== latestStatus
      || baselineEpoch !== latestEpoch
      || baselineSource !== latestSource
    ) {
      conflicts.push({
        pairKey: change.pairKey,
        memberASessionId: change.memberASessionId,
        memberBSessionId: change.memberBSessionId,
        desiredAction: change.action,
        baselineStatus,
        latestStatus,
        latestDecisionSource: latestSource,
        latestLinkEpoch: latestEpoch,
      });
    }
  }

  const nextBaseline: Record<string, OrcaBoardLinkView> = { ...params.draft.baselineByPair };
  const nextActive = new Set(params.draft.activePairs);
  const allServerKeys = new Set([
    ...Object.keys(params.draft.baselineByPair),
    ...Object.keys(latestByPair),
  ]);
  for (const key of allServerKeys) {
    if (editedKeys.has(key)) continue;
    const latest = latestByPair[key];
    if (latest) {
      nextBaseline[key] = latest;
      if (latest.status === 'active') nextActive.add(key);
      else nextActive.delete(key);
    } else {
      delete nextBaseline[key];
      nextActive.delete(key);
    }
  }

  return {
    conflicts,
    nonConflictingRebasedDraft: {
      baselineByPair: nextBaseline,
      activePairs: nextActive,
      undoStack: params.draft.undoStack,
    },
  };
}

export function adoptServerLinksKeepingDraftEdits(
  draft: PeerLinkDraftState,
  latestServerLinks: readonly OrcaBoardLinkView[],
): PeerLinkDraftState {
  const deltaChanges = computePeerLinkDeltaChanges(draft);
  const latestByPair = indexLinksByPair(latestServerLinks);
  const nextActive = new Set<string>();
  for (const [key, link] of Object.entries(latestByPair)) {
    if (link.status === 'active') nextActive.add(key);
  }
  for (const change of deltaChanges) {
    if (change.action === 'connect') nextActive.add(change.pairKey);
    else nextActive.delete(change.pairKey);
  }
  return {
    baselineByPair: latestByPair,
    activePairs: nextActive,
    undoStack: draft.undoStack,
  };
}

export function computeDisconnectImpact(params: {
  changes: readonly PeerLinkChange[];
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: readonly OrcaBoardMessageSummary[];
}): PeerDisconnectImpact[] {
  const disconnectChanges = params.changes.filter((change) => change.action === 'disconnect');
  if (disconnectChanges.length === 0) return [];
  const results: PeerDisconnectImpact[] = [];

  for (const change of disconnectChanges) {
    const messageIds = new Set<string>();
    const consumingIds = new Set<string>();

    if (params.liveQueue) {
      for (const entry of Object.values(params.liveQueue.queuedByMessageId)) {
        const key = peerPairKey(entry.senderSessionId, entry.recipientSessionId);
        if (key !== change.pairKey) continue;
        messageIds.add(entry.messageId);
        if (entry.consuming) consumingIds.add(entry.messageId);
      }
    }

    for (const message of params.messages) {
      if (message.channelKind !== 'peer') continue;
      if (message.deliveryStatus !== 'pending' && message.deliveryStatus !== 'queued') continue;
      const key = peerPairKey(message.senderSessionId, message.recipientSessionId);
      if (key !== change.pairKey) continue;
      messageIds.add(message.id);
    }

    if (messageIds.size > 0) {
      results.push({
        pairKey: change.pairKey,
        memberASessionId: change.memberASessionId,
        memberBSessionId: change.memberBSessionId,
        pendingCount: messageIds.size,
        consumingCount: consumingIds.size,
        messageIds: [...messageIds],
      });
    }
  }
  return results;
}

export function computePairPendingDeliveryCount(params: {
  memberASessionId: string;
  memberBSessionId: string;
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: readonly OrcaBoardMessageSummary[];
}): number {
  const key = peerPairKey(params.memberASessionId, params.memberBSessionId);
  if (!key) return 0;
  const impact = computeDisconnectImpact({
    changes: [{
      pairKey: key,
      memberASessionId: params.memberASessionId,
      memberBSessionId: params.memberBSessionId,
      action: 'disconnect',
    }],
    liveQueue: params.liveQueue,
    messages: params.messages,
  });
  return impact[0]?.pendingCount ?? 0;
}

export function detectInvalidDraftEndpoints(
  changes: readonly PeerLinkChange[],
  members: readonly PeerLinkMemberInfo[],
): PeerLinkChange[] {
  const memberBySession = new Map(members.map((member) => [member.sessionId, member]));
  return changes.filter((change) => {
    const memberA = memberBySession.get(change.memberASessionId);
    const memberB = memberBySession.get(change.memberBSessionId);
    if (!memberA || !memberB) return true;
    if (change.action === 'connect' && (!memberA.connectable || !memberB.connectable)) return true;
    return false;
  });
}

export function formatMemberWithDisambiguator(member: Pick<PeerLinkMemberInfo, 'displayName' | 'disambiguator'>): string {
  return member.disambiguator ? `${member.displayName} (${member.disambiguator})` : member.displayName;
}
