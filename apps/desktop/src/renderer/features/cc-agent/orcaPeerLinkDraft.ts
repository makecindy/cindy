import type {
  OrcaBoardLinkChangeInput,
  OrcaBoardLinkExpectedState,
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
  OrcaBoardPageCursor,
  OrcaBoardPairDisconnectPreview,
  OrcaBoardSnapshotResponse,
} from '@cindy/maker-shared/orca-peer-board-sync';
import type { BotAvatarProps } from '@/features/bots/BotAvatar';
import type { WorkerTeamDevice, WorkerTeamExistingMember } from './workerTeamDraft';

export type PeerLinkAction = 'connect' | 'disconnect';

export type PeerLinkVisualState = 'saved' | 'pending_add' | 'pending_remove' | 'none';

export type PeerLinkSaveChangeKind =
  | 'add'
  | 'disconnect'
  | 'keep_connected_user_override'
  | 'keep_disconnected_user_override';

export interface MemberPeerRelationSummary {
  readonly effectivePeers: readonly string[];
  readonly savedPeers: readonly string[];
  readonly pendingAddPeers: readonly string[];
  readonly pendingRemovePeers: readonly string[];
  readonly visibleWirePeers: readonly string[];
}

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

export interface PeerLinkUndoEntry {
  readonly pairKey: string;
  readonly previousActive: boolean;
}

export interface PeerLinkDraftState {
  baselineByPair: Readonly<Record<string, OrcaBoardLinkView>>;
  activePairs: ReadonlySet<string>;
  undoStack: readonly PeerLinkUndoEntry[];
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

export type PeerDisconnectImpactIncompleteReason =
  | 'unrestored_window_truncated'
  | 'live_queue_unavailable'
  | 'unverified_pending'
  | 'preview_unavailable'
  | 'queue_evidence_unavailable';

export interface PeerDisconnectImpact {
  pairKey: string;
  memberASessionId: string;
  memberBSessionId: string;
  pendingCount: number;
  consumingCount: number;
  uncertainCount?: number;
  messageIds: readonly string[];
  consumingMessageIds: readonly string[];
  uncertainMessageIds?: readonly string[];
  incomplete: boolean;
  incompleteReason?: PeerDisconnectImpactIncompleteReason;
}

export interface OrcaBoardScopeIdentity {
  readonly accountScopeId: string;
  readonly hostInstanceId: string;
  readonly dbInstanceId: string;
  readonly teamId: string;
  readonly teamCreatedAt: number;
}

export type PeerOrchestrationEntryState =
  | { readonly status: 'allowed' }
  | { readonly status: 'remote_lead'; readonly leadComputerName: string }
  | { readonly status: 'unsupported_ssh' }
  | { readonly status: 'resolving' }
  | { readonly status: 'hidden' };

export interface LiveQueueVersionToken {
  readonly hostInstanceId: string;
  readonly syncEpoch: number;
  readonly liveQueueSeq: number;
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

export function mergeSavedServerLinks(
  currentServerLinks: readonly OrcaBoardLinkView[],
  savedDeltaLinks: readonly OrcaBoardLinkView[],
): OrcaBoardLinkView[] {
  const merged = indexLinksByPair(currentServerLinks);
  for (const link of savedDeltaLinks) {
    const key = peerPairKey(link.memberASessionId, link.memberBSessionId);
    if (!key) continue;
    const prev = merged[key];
    if (!prev || link.linkEpoch >= prev.linkEpoch) {
      merged[key] = link;
    }
  }
  return Object.keys(merged)
    .sort()
    .map((key) => merged[key]!);
}

export function pruneLocalStateAfterSave(params: {
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: readonly OrcaBoardMessageSummary[];
  voidedMessageIds: readonly string[];
}): {
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: OrcaBoardMessageSummary[];
} {
  if (params.voidedMessageIds.length === 0) {
    return {
      liveQueue: params.liveQueue,
      messages: [...params.messages],
    };
  }
  const voidedSet = new Set(params.voidedMessageIds);
  let nextLiveQueue = params.liveQueue;
  if (params.liveQueue) {
    const nextQueued: Record<string, OrcaBoardLiveQueueOverlay['queuedByMessageId'][string]> = {};
    for (const [id, entry] of Object.entries(params.liveQueue.queuedByMessageId)) {
      if (voidedSet.has(id) || voidedSet.has(entry.messageId)) continue;
      nextQueued[id] = entry;
    }
    nextLiveQueue = {
      ...params.liveQueue,
      queuedByMessageId: nextQueued,
    };
  }
  const nextMessages = params.messages.map((message) => (
    voidedSet.has(message.id)
      ? { ...message, deliveryStatus: 'voided_disconnected' as const }
      : message
  ));
  return {
    liveQueue: nextLiveQueue,
    messages: nextMessages,
  };
}

export function shouldAcceptLiveQueueOverlay(
  previous: LiveQueueVersionToken | null,
  candidate: OrcaBoardLiveQueueOverlay,
): boolean {
  if (!previous) return true;
  if (candidate.hostInstanceId !== previous.hostInstanceId) return true;
  if (candidate.syncEpoch !== previous.syncEpoch) {
    return candidate.syncEpoch > previous.syncEpoch;
  }
  return candidate.liveQueueSeq >= previous.liveQueueSeq;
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

export function getPairVisualState(
  draft: PeerLinkDraftState,
  a: string,
  b: string,
): PeerLinkVisualState {
  const key = peerPairKey(a, b);
  if (!key) return 'none';
  const baselineActive = draft.baselineByPair[key]?.status === 'active';
  const draftActive = draft.activePairs.has(key);
  if (baselineActive && draftActive) return 'saved';
  if (!baselineActive && draftActive) return 'pending_add';
  if (baselineActive && !draftActive) return 'pending_remove';
  return 'none';
}

export function summarizeMemberPeerRelations(
  draft: PeerLinkDraftState,
  sessionId: string,
  validSessionIds?: ReadonlySet<string>,
): MemberPeerRelationSummary {
  const allKeys = new Set<string>([
    ...Object.keys(draft.baselineByPair),
    ...draft.activePairs,
  ]);
  const effectivePeers: string[] = [];
  const savedPeers: string[] = [];
  const pendingAddPeers: string[] = [];
  const pendingRemovePeers: string[] = [];
  const visibleWirePeers: string[] = [];

  for (const key of allKeys) {
    const pair = parsePeerPairKey(key);
    if (!pair) continue;
    let peerId: string | null = null;
    if (pair[0] === sessionId) peerId = pair[1];
    else if (pair[1] === sessionId) peerId = pair[0];
    if (!peerId) continue;
    if (validSessionIds && !validSessionIds.has(peerId)) continue;

    const baselineActive = draft.baselineByPair[key]?.status === 'active';
    const draftActive = draft.activePairs.has(key);
    if (baselineActive) {
      effectivePeers.push(peerId);
    }
    if (baselineActive && draftActive) {
      savedPeers.push(peerId);
      visibleWirePeers.push(peerId);
    } else if (!baselineActive && draftActive) {
      pendingAddPeers.push(peerId);
      visibleWirePeers.push(peerId);
    } else if (baselineActive && !draftActive) {
      pendingRemovePeers.push(peerId);
      visibleWirePeers.push(peerId);
    }
  }

  effectivePeers.sort();
  savedPeers.sort();
  pendingAddPeers.sort();
  pendingRemovePeers.sort();
  visibleWirePeers.sort();

  return {
    effectivePeers,
    savedPeers,
    pendingAddPeers,
    pendingRemovePeers,
    visibleWirePeers,
  };
}

export function classifyPeerLinkSaveChangeKind(params: {
  change: PeerLinkChange;
  baselineByPair: Readonly<Record<string, OrcaBoardLinkView>>;
  overrideUpgradeKeys?: ReadonlySet<string>;
}): PeerLinkSaveChangeKind {
  const baseline = params.baselineByPair[params.change.pairKey];
  const isSameStateLeadOverride = Boolean(
    params.overrideUpgradeKeys?.has(params.change.pairKey)
    || (
      baseline
      && baseline.decisionSource === 'lead'
      && baseline.status === (params.change.action === 'connect' ? 'active' : 'disconnected')
    ),
  );
  if (isSameStateLeadOverride) {
    return params.change.action === 'connect'
      ? 'keep_connected_user_override'
      : 'keep_disconnected_user_override';
  }
  return params.change.action === 'connect' ? 'add' : 'disconnect';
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
      undoStack: [...draft.undoStack, { pairKey: key, previousActive: currentlyActive }],
    },
  };
}

export function undoPeerLinkDraft(draft: PeerLinkDraftState): PeerLinkDraftState {
  if (draft.undoStack.length === 0) return draft;
  const entry = draft.undoStack[draft.undoStack.length - 1]!;
  const nextActive = new Set(draft.activePairs);
  if (entry.previousActive) nextActive.add(entry.pairKey);
  else nextActive.delete(entry.pairKey);
  return {
    baselineByPair: draft.baselineByPair,
    activePairs: nextActive,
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

function sameServerLinkState(
  a: OrcaBoardLinkView | undefined,
  b: OrcaBoardLinkView | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.status === b.status
    && a.linkEpoch === b.linkEpoch
    && a.decisionSource === b.decisionSource
  );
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
  const rebasedExternalKeys = new Set<string>();
  const allServerKeys = new Set([
    ...Object.keys(params.draft.baselineByPair),
    ...Object.keys(latestByPair),
  ]);
  for (const key of allServerKeys) {
    if (editedKeys.has(key)) continue;
    const previousBaseline = params.draft.baselineByPair[key];
    const latest = latestByPair[key];
    if (!sameServerLinkState(previousBaseline, latest)) {
      rebasedExternalKeys.add(key);
    }
    if (latest) {
      nextBaseline[key] = latest;
      if (latest.status === 'active') nextActive.add(key);
      else nextActive.delete(key);
    } else {
      delete nextBaseline[key];
      nextActive.delete(key);
    }
  }

  const nextUndoStack = rebasedExternalKeys.size > 0
    ? params.draft.undoStack.filter((entry) => !rebasedExternalKeys.has(entry.pairKey))
    : params.draft.undoStack;

  return {
    conflicts,
    nonConflictingRebasedDraft: {
      baselineByPair: nextBaseline,
      activePairs: nextActive,
      undoStack: nextUndoStack,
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

  const baselineChangedKeys = new Set<string>();
  const allKeys = new Set<string>([
    ...Object.keys(draft.baselineByPair),
    ...Object.keys(latestByPair),
    ...draft.undoStack.map((entry) => entry.pairKey),
  ]);
  for (const key of allKeys) {
    if (!sameServerLinkState(draft.baselineByPair[key], latestByPair[key])) {
      baselineChangedKeys.add(key);
    }
  }

  const lastIndexByChangedKey = new Map<string, number>();
  draft.undoStack.forEach((entry, index) => {
    if (baselineChangedKeys.has(entry.pairKey)) {
      lastIndexByChangedKey.set(entry.pairKey, index);
    }
  });

  const nextUndoStack: PeerLinkUndoEntry[] = [];
  draft.undoStack.forEach((entry, index) => {
    if (!baselineChangedKeys.has(entry.pairKey)) {
      nextUndoStack.push(entry);
      return;
    }
    if (lastIndexByChangedKey.get(entry.pairKey) !== index) {
      return;
    }
    const latestActive = latestByPair[entry.pairKey]?.status === 'active';
    const desiredActive = nextActive.has(entry.pairKey);
    if (desiredActive !== latestActive) {
      nextUndoStack.push({
        pairKey: entry.pairKey,
        previousActive: latestActive,
      });
    }
  });

  return {
    baselineByPair: latestByPair,
    activePairs: nextActive,
    undoStack: nextUndoStack,
  };
}

export function buildPeerLinkConflictSignature(conflicts: readonly PeerLinkConflict[]): string {
  return [...conflicts]
    .sort((a, b) => a.pairKey.localeCompare(b.pairKey))
    .map((c) => `${c.pairKey}:${c.desiredAction}:${c.baselineStatus}:${c.latestStatus}:${c.latestLinkEpoch}:${c.latestDecisionSource ?? ''}`)
    .join('|');
}

export function buildDisconnectImpactSignature(impacts: readonly PeerDisconnectImpact[]): string {
  return [...impacts]
    .sort((a, b) => a.pairKey.localeCompare(b.pairKey))
    .map((i) => {
      const uncertainIds = i.uncertainMessageIds ?? [];
      const uncertainCount = i.uncertainCount ?? uncertainIds.length;
      return `${i.pairKey}:${i.pendingCount}:${i.consumingCount}:${uncertainCount}:${i.incomplete ? 1 : 0}:${i.incompleteReason ?? ''}:${i.messageIds.join(',')}:${i.consumingMessageIds.join(',')}:${uncertainIds.join(',')}`;
    })
    .join('|');
}

export function extractSnapshotScopeIdentity(
  response: Pick<OrcaBoardSnapshotResponse, 'cursor'>,
): OrcaBoardScopeIdentity {
  return {
    accountScopeId: response.cursor.accountScopeId,
    hostInstanceId: response.cursor.hostInstanceId,
    dbInstanceId: response.cursor.dbInstanceId,
    teamId: response.cursor.teamId,
    teamCreatedAt: response.cursor.teamCreatedAt,
  };
}

export function sameSnapshotScopeIdentity(
  a: OrcaBoardScopeIdentity | null,
  b: OrcaBoardScopeIdentity | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.accountScopeId === b.accountScopeId
    && a.hostInstanceId === b.hostInstanceId
    && a.dbInstanceId === b.dbInstanceId
    && a.teamId === b.teamId
    && a.teamCreatedAt === b.teamCreatedAt
  );
}

export function hasSnapshotDisconnectPreviewCapability(params: {
  response: Pick<OrcaBoardSnapshotResponse, 'cursor' | 'disconnectPreviewByPair'>;
  expectedTeamId: string;
  expectedLeadSessionId: string;
}): boolean {
  const { cursor, disconnectPreviewByPair } = params.response;
  if (!disconnectPreviewByPair || typeof disconnectPreviewByPair !== 'object') {
    return false;
  }
  if (
    cursor.teamId !== params.expectedTeamId
    || cursor.callerSessionId !== params.expectedLeadSessionId
    || cursor.callerRole !== 'lead'
    || cursor.accountScopeId.trim().length === 0
    || cursor.hostInstanceId.trim().length === 0
  ) {
    return false;
  }
  return true;
}

export function buildDisconnectImpactsFromPreview(params: {
  changes: readonly PeerLinkChange[];
  disconnectPreviewByPair: Readonly<Record<string, OrcaBoardPairDisconnectPreview>> | null | undefined;
  latestLinksByPair?: Readonly<Record<string, OrcaBoardLinkView>>;
}): PeerDisconnectImpact[] {
  const disconnectChanges = params.changes.filter((change) => change.action === 'disconnect');
  if (disconnectChanges.length === 0) return [];

  const results: PeerDisconnectImpact[] = [];
  for (const change of disconnectChanges) {
    const serverLink = params.latestLinksByPair?.[change.pairKey];
    if (serverLink && serverLink.status === 'disconnected') {
      continue;
    }
    if (!params.disconnectPreviewByPair) {
      results.push({
        pairKey: change.pairKey,
        memberASessionId: change.memberASessionId,
        memberBSessionId: change.memberBSessionId,
        pendingCount: 0,
        consumingCount: 0,
        uncertainCount: 0,
        messageIds: [],
        consumingMessageIds: [],
        uncertainMessageIds: [],
        incomplete: true,
        incompleteReason: 'preview_unavailable',
      });
      continue;
    }

    const preview = params.disconnectPreviewByPair[change.pairKey];
    if (!preview) {
      const serverLink = params.latestLinksByPair?.[change.pairKey];
      if (!serverLink || serverLink.status === 'active') {
        results.push({
          pairKey: change.pairKey,
          memberASessionId: change.memberASessionId,
          memberBSessionId: change.memberBSessionId,
          pendingCount: 0,
          consumingCount: 0,
          uncertainCount: 0,
          messageIds: [],
          consumingMessageIds: [],
          uncertainMessageIds: [],
          incomplete: true,
          incompleteReason: 'preview_unavailable',
        });
      }
      continue;
    }

    if (preview.unavailableReason === 'QUEUE_EVIDENCE_UNAVAILABLE') {
      results.push({
        pairKey: change.pairKey,
        memberASessionId: change.memberASessionId,
        memberBSessionId: change.memberBSessionId,
        pendingCount: 0,
        consumingCount: 0,
        uncertainCount: 0,
        messageIds: [],
        consumingMessageIds: [],
        uncertainMessageIds: [],
        incomplete: true,
        incompleteReason: 'queue_evidence_unavailable',
      });
      continue;
    }

    const voidable = [...preview.voidableMessageIds].sort();
    const uncertain = [...preview.uncertainMessageIds].sort();
    const inFlight = [...preview.inFlightMessageIds].sort();
    if (voidable.length > 0 || uncertain.length > 0 || inFlight.length > 0) {
      results.push({
        pairKey: change.pairKey,
        memberASessionId: change.memberASessionId,
        memberBSessionId: change.memberBSessionId,
        pendingCount: voidable.length,
        consumingCount: inFlight.length,
        uncertainCount: uncertain.length,
        messageIds: voidable,
        consumingMessageIds: inFlight,
        uncertainMessageIds: uncertain,
        incomplete: false,
      });
    }
  }
  return results;
}

export function buildPairDisconnectImpactFromPreview(params: {
  memberASessionId: string;
  memberBSessionId: string;
  disconnectPreviewByPair: Readonly<Record<string, OrcaBoardPairDisconnectPreview>> | null | undefined;
  latestLinksByPair?: Readonly<Record<string, OrcaBoardLinkView>>;
}): PeerDisconnectImpact | null {
  const key = peerPairKey(params.memberASessionId, params.memberBSessionId);
  if (!key) return null;
  const impacts = buildDisconnectImpactsFromPreview({
    changes: [{
      pairKey: key,
      memberASessionId: params.memberASessionId,
      memberBSessionId: params.memberBSessionId,
      action: 'disconnect',
    }],
    disconnectPreviewByPair: params.disconnectPreviewByPair,
    latestLinksByPair: params.latestLinksByPair,
  });
  return impacts[0] ?? null;
}

export function computeOverrideOwnershipUpgradeChanges(params: {
  conflicts: readonly PeerLinkConflict[];
  latestServerLinks: readonly OrcaBoardLinkView[];
}): PeerLinkChange[] {
  const latestByPair = indexLinksByPair(params.latestServerLinks);
  const upgrades: PeerLinkChange[] = [];
  const seen = new Set<string>();
  for (const conflict of params.conflicts) {
    if (seen.has(conflict.pairKey)) continue;
    const latest = latestByPair[conflict.pairKey];
    if (!latest || latest.decisionSource !== 'lead') continue;
    const desiredStatus = conflict.desiredAction === 'connect' ? 'active' : 'disconnected';
    if (latest.status !== desiredStatus) continue;
    seen.add(conflict.pairKey);
    upgrades.push({
      pairKey: conflict.pairKey,
      memberASessionId: conflict.memberASessionId,
      memberBSessionId: conflict.memberBSessionId,
      action: conflict.desiredAction,
    });
  }
  return upgrades.sort((a, b) => a.pairKey.localeCompare(b.pairKey));
}

export function mergePeerLinkChanges(
  primary: readonly PeerLinkChange[],
  secondary: readonly PeerLinkChange[],
): PeerLinkChange[] {
  const byKey = new Map<string, PeerLinkChange>();
  for (const change of primary) {
    byKey.set(change.pairKey, change);
  }
  for (const change of secondary) {
    if (!byKey.has(change.pairKey)) {
      byKey.set(change.pairKey, change);
    }
  }
  return [...byKey.values()].sort((a, b) => a.pairKey.localeCompare(b.pairKey));
}

export function buildPreconditionedLinkChanges(params: {
  changes: readonly PeerLinkChange[];
  baselineByPair: Readonly<Record<string, OrcaBoardLinkView>>;
  disconnectPreviewByPair: Readonly<Record<string, OrcaBoardPairDisconnectPreview>>;
}): OrcaBoardLinkChangeInput[] {
  return params.changes.map((change) => {
    const baseline = params.baselineByPair[change.pairKey];
    const expectedLink: OrcaBoardLinkExpectedState = baseline
      ? {
          status: baseline.status,
          linkEpoch: baseline.linkEpoch,
          decisionSource: baseline.decisionSource,
        }
      : {
          status: 'none',
          linkEpoch: 0,
          decisionSource: null,
        };
    if (change.action === 'disconnect') {
      if (baseline?.status === 'disconnected') {
        return {
          memberASessionId: change.memberASessionId,
          memberBSessionId: change.memberBSessionId,
          action: 'disconnect',
          expectedLink,
          expectedVoidableMessageIds: [],
          expectedUncertainMessageIds: [],
        };
      }
      const preview = params.disconnectPreviewByPair[change.pairKey];
      if (!preview || preview.unavailableReason) {
        throw new Error(`Disconnect preview unavailable for ${change.pairKey}`);
      }
      return {
        memberASessionId: change.memberASessionId,
        memberBSessionId: change.memberBSessionId,
        action: 'disconnect',
        expectedLink,
        expectedVoidableMessageIds: [...preview.voidableMessageIds].sort(),
        expectedUncertainMessageIds: [...preview.uncertainMessageIds].sort(),
      };
    }
    return {
      memberASessionId: change.memberASessionId,
      memberBSessionId: change.memberBSessionId,
      action: 'connect',
      expectedLink,
    };
  });
}

export function resolvePeerOrchestrationEntryEligibility(params: {
  peerCollabEffectiveEnabled: boolean;
  existingTeamId?: string;
  existingLeadSessionId?: string;
  showingProgress: boolean;
  existingMemberCount: number;
  existingMemberHostId?: string | null;
  leadComputerIsCurrent?: boolean;
  leadComputerName: string;
  authDeviceId?: string | null;
  deviceDirectory?: readonly { readonly deviceId: string; readonly isSelf?: boolean }[] | null;
  devicesReady?: boolean;
  sshRemote?: boolean;
}): PeerOrchestrationEntryState {
  if (
    !params.peerCollabEffectiveEnabled
    || !params.existingTeamId
    || !params.existingLeadSessionId
    || params.showingProgress
    || params.existingMemberCount <= 0
  ) {
    return { status: 'hidden' };
  }

  const resolveLocalCapability = (): PeerOrchestrationEntryState => (
    params.sshRemote === true ? { status: 'unsupported_ssh' } : { status: 'allowed' }
  );

  const hostId = params.existingMemberHostId?.trim() || null;
  if (hostId === null) {
    if (params.leadComputerIsCurrent === false) {
      return { status: 'remote_lead', leadComputerName: params.leadComputerName };
    }
    return resolveLocalCapability();
  }

  const selfDeviceId =
    params.authDeviceId?.trim()
    || params.deviceDirectory?.find((device) => device.isSelf)?.deviceId.trim()
    || null;
  if (selfDeviceId !== null) {
    if (hostId === selfDeviceId) {
      return resolveLocalCapability();
    }
    return { status: 'remote_lead', leadComputerName: params.leadComputerName };
  }

  const matchedDevice = params.deviceDirectory?.find((device) => device.deviceId === hostId);
  if (matchedDevice !== undefined) {
    if (matchedDevice.isSelf === true) {
      return resolveLocalCapability();
    }
    return { status: 'remote_lead', leadComputerName: params.leadComputerName };
  }

  if (params.leadComputerIsCurrent === true) {
    return resolveLocalCapability();
  }

  if (params.devicesReady === false || params.deviceDirectory === null) {
    return { status: 'resolving' };
  }

  return { status: 'remote_lead', leadComputerName: params.leadComputerName };
}

export function buildDeltaChangeSignature(changes: readonly PeerLinkChange[]): string {
  return [...changes]
    .sort((a, b) => a.pairKey.localeCompare(b.pairKey))
    .map((c) => `${c.pairKey}:${c.action}`)
    .join('|');
}

export function computeDisconnectImpact(params: {
  changes: readonly PeerLinkChange[];
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: readonly OrcaBoardMessageSummary[];
  hasMore?: boolean;
}): PeerDisconnectImpact[] {
  const disconnectChanges = params.changes.filter((change) => change.action === 'disconnect');
  if (disconnectChanges.length === 0) return [];

  const peerMessageById = new Map<string, OrcaBoardMessageSummary>();
  for (const message of params.messages) {
    if (message.channelKind === 'peer') {
      peerMessageById.set(message.id, message);
    }
  }

  const results: PeerDisconnectImpact[] = [];
  for (const change of disconnectChanges) {
    const messageIds = new Set<string>();
    const consumingIds = new Set<string>();
    const seenLiveQueueIds = new Set<string>();
    let incomplete = false;
    let incompleteReason: PeerDisconnectImpactIncompleteReason | undefined;

    const markIncomplete = (reason: PeerDisconnectImpactIncompleteReason) => {
      incomplete = true;
      if (!incompleteReason) incompleteReason = reason;
    };

    if (params.liveQueue) {
      for (const entry of Object.values(params.liveQueue.queuedByMessageId)) {
        const key = peerPairKey(entry.senderSessionId, entry.recipientSessionId);
        if (key !== change.pairKey) continue;
        seenLiveQueueIds.add(entry.messageId);
        const dbMessage = peerMessageById.get(entry.messageId);
        if (
          dbMessage
          && dbMessage.deliveryStatus !== 'pending'
          && dbMessage.deliveryStatus !== 'queued'
        ) {
          continue;
        }
        if (entry.consuming) {
          consumingIds.add(entry.messageId);
          continue;
        }
        if (entry.deliveryMode === 'steer') {
          continue;
        }
        if (!dbMessage && entry.held) {
          markIncomplete('unverified_pending');
          continue;
        }
        messageIds.add(entry.messageId);
      }
    }

    for (const message of params.messages) {
      if (message.channelKind !== 'peer') continue;
      if (message.deliveryStatus !== 'pending' && message.deliveryStatus !== 'queued') continue;
      const key = peerPairKey(message.senderSessionId, message.recipientSessionId);
      if (key !== change.pairKey) continue;
      if (seenLiveQueueIds.has(message.id)) continue;

      const recipientRestored =
        params.liveQueue !== null
        && params.liveQueue.queueRestoredBySession[message.recipientSessionId] === true;
      if (recipientRestored) {
        continue;
      }

      if (message.deliveryStatus === 'queued') {
        messageIds.add(message.id);
      } else {
        markIncomplete('unverified_pending');
      }
    }

    if (!params.liveQueue) {
      markIncomplete('live_queue_unavailable');
    } else if (
      params.hasMore === true
      && (
        params.liveQueue.queueRestoredBySession[change.memberASessionId] !== true
        || params.liveQueue.queueRestoredBySession[change.memberBSessionId] !== true
      )
    ) {
      markIncomplete('unrestored_window_truncated');
    }

    if (messageIds.size > 0 || consumingIds.size > 0 || incomplete) {
      results.push({
        pairKey: change.pairKey,
        memberASessionId: change.memberASessionId,
        memberBSessionId: change.memberBSessionId,
        pendingCount: messageIds.size,
        consumingCount: consumingIds.size,
        messageIds: [...messageIds].sort(),
        consumingMessageIds: [...consumingIds].sort(),
        incomplete,
        ...(incompleteReason ? { incompleteReason } : {}),
      });
    }
  }
  return results;
}

export async function collectDisconnectImpactsWithBoundedPaging(params: {
  changes: readonly PeerLinkChange[];
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: readonly OrcaBoardMessageSummary[];
  hasMore: boolean;
  nextBeforeCursor: OrcaBoardPageCursor | null;
  fetchOlderPage: (beforeCursor: OrcaBoardPageCursor) => Promise<
    Pick<OrcaBoardSnapshotResponse, 'ok' | 'messages' | 'hasMore' | 'nextBeforeCursor'>
    | { ok: false }
  >;
  maxExtraPages?: number;
}): Promise<{
  impacts: PeerDisconnectImpact[];
  messages: OrcaBoardMessageSummary[];
  hasMore: boolean;
  nextBeforeCursor: OrcaBoardPageCursor | null;
}> {
  const disconnectChanges = params.changes.filter((change) => change.action === 'disconnect');
  const mergedMessagesById = new Map<string, OrcaBoardMessageSummary>();
  for (const msg of params.messages) {
    mergedMessagesById.set(msg.id, msg);
  }
  let hasMore = params.hasMore;
  let nextCursor = params.nextBeforeCursor;
  const maxPages = params.maxExtraPages ?? 5;

  const needsPaging = (): boolean => {
    if (!hasMore || !nextCursor || disconnectChanges.length === 0) return false;
    const currentImpacts = computeDisconnectImpact({
      changes: disconnectChanges,
      liveQueue: params.liveQueue,
      messages: [...mergedMessagesById.values()],
      hasMore,
    });
    return currentImpacts.some(
      (item) =>
        item.incompleteReason === 'unrestored_window_truncated'
        || item.incompleteReason === 'unverified_pending',
    );
  };

  let pagesFetched = 0;
  let pageFetchFailed = false;
  while (pagesFetched < maxPages && needsPaging() && nextCursor) {
    pagesFetched += 1;
    try {
      const page = await params.fetchOlderPage(nextCursor);
      if (!page.ok) {
        pageFetchFailed = true;
        break;
      }
      for (const msg of page.messages) {
        if (!mergedMessagesById.has(msg.id)) {
          mergedMessagesById.set(msg.id, msg);
        }
      }
      hasMore = page.hasMore;
      nextCursor = page.nextBeforeCursor;
      if (!nextCursor) break;
    } catch {
      pageFetchFailed = true;
      break;
    }
  }

  const allMessages = [...mergedMessagesById.values()];
  const impacts = computeDisconnectImpact({
    changes: disconnectChanges,
    liveQueue: params.liveQueue,
    messages: allMessages,
    hasMore: hasMore || pageFetchFailed,
  });

  return {
    impacts,
    messages: allMessages,
    hasMore: hasMore || pageFetchFailed,
    nextBeforeCursor: nextCursor,
  };
}

export function computePairDisconnectImpact(params: {
  memberASessionId: string;
  memberBSessionId: string;
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: readonly OrcaBoardMessageSummary[];
  hasMore?: boolean;
}): PeerDisconnectImpact | null {
  const key = peerPairKey(params.memberASessionId, params.memberBSessionId);
  if (!key) return null;
  const impacts = computeDisconnectImpact({
    changes: [{
      pairKey: key,
      memberASessionId: params.memberASessionId,
      memberBSessionId: params.memberBSessionId,
      action: 'disconnect',
    }],
    liveQueue: params.liveQueue,
    messages: params.messages,
    hasMore: params.hasMore,
  });
  return impacts[0] ?? null;
}

export function computePairPendingDeliveryCount(params: {
  memberASessionId: string;
  memberBSessionId: string;
  liveQueue: OrcaBoardLiveQueueOverlay | null;
  messages: readonly OrcaBoardMessageSummary[];
  hasMore?: boolean;
}): number {
  return computePairDisconnectImpact(params)?.pendingCount ?? 0;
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

export function pruneInvalidDraftChanges(
  draft: PeerLinkDraftState,
  members: readonly PeerLinkMemberInfo[],
): { draft: PeerLinkDraftState; prunedPairKeys: readonly string[] } {
  const deltaChanges = computePeerLinkDeltaChanges(draft);
  const invalid = detectInvalidDraftEndpoints(deltaChanges, members);
  if (invalid.length === 0) {
    return { draft, prunedPairKeys: [] };
  }
  const invalidKeys = new Set(invalid.map((item) => item.pairKey));
  const nextActive = new Set(draft.activePairs);
  for (const key of invalidKeys) {
    const baselineActive = draft.baselineByPair[key]?.status === 'active';
    if (baselineActive) nextActive.add(key);
    else nextActive.delete(key);
  }
  const nextUndo = draft.undoStack.filter((entry) => !invalidKeys.has(entry.pairKey));
  return {
    prunedPairKeys: [...invalidKeys].sort(),
    draft: {
      baselineByPair: draft.baselineByPair,
      activePairs: nextActive,
      undoStack: nextUndo,
    },
  };
}

export function formatMemberWithDisambiguator(member: Pick<PeerLinkMemberInfo, 'displayName' | 'disambiguator'>): string {
  return member.disambiguator ? `${member.displayName} (${member.disambiguator})` : member.displayName;
}
