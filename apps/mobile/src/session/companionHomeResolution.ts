import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { CLOUD_ROW_REVISION } from '@/chat/cloudCompanion';
import type { ChatActor } from '@/chat/chatServerClient';
import { getActiveMobileSessionRealm } from '@/config/env';
import {
  isCurrentRemoteCollectionReply, peekRemoteCollectionCache, peekRemoteCollectionCacheForAccount,
  peekRemoteCollectionReplies, type RemoteCollectionConnection, type RemoteCollectionReplies,
} from '@/device-link/remoteResourceAvailability';
import { peekCachedCloudHome, peekRemoteResourceSnapshot } from '@/device-link/remoteResourceCache';
import type { HostedRemoteCollectionItem, RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';

const TEAMMATES_COLLECTION_ID = 'teammates';
const MAX_REMEMBERED_COMPANION_SESSIONS = 32;

const rememberedCompanionSessions = new Map<string, ResolvedCompanionHomeTarget>();

export interface ResolvedCompanionHomeTarget {
  deviceId: string;
  deviceName?: string;
  botId: string;
  sessionId?: string;
}

function rememberedSessionKey(accountId: string, accountGeneration: number, sessionId: string): string {
  return JSON.stringify([accountId, accountGeneration, sessionId]);
}

export function rememberResolvedCompanionSession(
  sessionId: string,
  target: Omit<ResolvedCompanionHomeTarget, 'sessionId'>,
): void {
  if (!sessionId || !target.deviceId || !target.botId) return;
  const owner = getMobileAuthOwner();
  if (!owner.accountId || owner.switching) return;
  const key = rememberedSessionKey(owner.accountId, owner.generation, sessionId);
  rememberedCompanionSessions.delete(key);
  rememberedCompanionSessions.set(key, {
    deviceId: target.deviceId,
    botId: target.botId,
    sessionId,
    ...(target.deviceName ? { deviceName: target.deviceName } : {}),
  });
  while (rememberedCompanionSessions.size > MAX_REMEMBERED_COMPANION_SESSIONS) {
    const oldest = rememberedCompanionSessions.keys().next().value;
    if (oldest === undefined) break;
    rememberedCompanionSessions.delete(oldest);
  }
}

export function clearRememberedCompanionSessions(): void {
  rememberedCompanionSessions.clear();
}

export function companionRowConversationSessionId(row: HostedRemoteCollectionItem): string | null {
  if (row.item.ref.kind !== 'bot') return null;
  const target = row.item.links.find(
    (link) => link.rel === 'conversation' && link.target.kind === 'session',
  )?.target;
  return target?.kind === 'session' && target.sessionId ? target.sessionId : null;
}

function rowFreshnessMs(row: HostedRemoteCollectionItem): number {
  const timestamp = typeof row.item.display.timestamp === 'number' && Number.isFinite(row.item.display.timestamp)
    ? row.item.display.timestamp : 0;
  const lastReplyAt = typeof row.item.display.lastReplyAt === 'number' && Number.isFinite(row.item.display.lastReplyAt)
    ? row.item.display.lastReplyAt : 0;
  return Math.max(timestamp, lastReplyAt);
}

function onlineRank(online: boolean | null | undefined): number {
  if (online === true) return 2;
  if (online === false) return 0;
  return 1;
}

function isBetterTeammateRow(
  candidate: HostedRemoteCollectionItem,
  existing: HostedRemoteCollectionItem,
  isDeviceOnline: (deviceId: string) => boolean | null | undefined,
  hasCurrentReply?: (row: HostedRemoteCollectionItem) => boolean,
): boolean {
  if (hasCurrentReply && candidate.item.ref.id === existing.item.ref.id) {
    const candidateReplied = hasCurrentReply(candidate);
    const existingReplied = hasCurrentReply(existing);
    if (candidateReplied !== existingReplied) return candidateReplied;
  }
  const candidateOnline = onlineRank(isDeviceOnline(candidate.host.deviceId));
  const existingOnline = onlineRank(isDeviceOnline(existing.host.deviceId));
  if (candidateOnline !== existingOnline) return candidateOnline > existingOnline;
  const candidateLive = candidate.item.revision !== CLOUD_ROW_REVISION;
  const existingLive = existing.item.revision !== CLOUD_ROW_REVISION;
  if (candidateLive !== existingLive) return candidateLive;
  const candidateFreshness = rowFreshnessMs(candidate);
  const existingFreshness = rowFreshnessMs(existing);
  if (candidateFreshness !== existingFreshness) return candidateFreshness > existingFreshness;
  return false;
}

export function dedupeMigratedTeammateRows(
  items: readonly HostedRemoteCollectionItem[],
  isHostOnline: (host: RemoteResourceHostTarget) => boolean,
): HostedRemoteCollectionItem[] {
  const winners = new Map<string, { index: number; row: HostedRemoteCollectionItem }>();
  const onlineByDevice = (deviceId: string): boolean => {
    const match = items.find((row) => row.host.deviceId === deviceId);
    return match ? isHostOnline(match.host) : false;
  };
  const slots: Array<HostedRemoteCollectionItem | null> = [];
  for (const row of items) {
    const conversationId = companionRowConversationSessionId(row);
    if (!conversationId) {
      slots.push(row);
      continue;
    }
    const groupKey = JSON.stringify([row.item.ref.id, conversationId]);
    const existing = winners.get(groupKey);
    if (!existing) {
      const index = slots.length;
      slots.push(row);
      winners.set(groupKey, { index, row });
      continue;
    }
    if (isBetterTeammateRow(row, existing.row, onlineByDevice)) {
      slots[existing.index] = row;
      winners.set(groupKey, { index: existing.index, row });
    }
  }
  return slots.filter((row): row is HostedRemoteCollectionItem => row !== null);
}

export function resolveCompanionHomeTarget(input: {
  sessionId: string;
  routeBotId?: string | null;
  cloudSupported: boolean;
  cloudActors: readonly ChatActor[];
  teammateRows: readonly HostedRemoteCollectionItem[];
  connection?: RemoteCollectionConnection;
  replyEpochs?: RemoteCollectionReplies;
  isDeviceOnline: (deviceId: string) => boolean | null | undefined;
  isDeviceRevoked?: (deviceId: string) => boolean;
}): ResolvedCompanionHomeTarget | null {
  const {
    sessionId,
    routeBotId,
    cloudSupported,
    cloudActors,
    teammateRows,
    connection,
    replyEpochs,
    isDeviceOnline,
    isDeviceRevoked,
  } = input;
  const hasCurrentReply = connection && replyEpochs
    ? (row: HostedRemoteCollectionItem) => isCurrentRemoteCollectionReply(row, connection, replyEpochs)
    : undefined;
  const activeRows = teammateRows.filter(
    (row) => row.item.ref.kind === 'bot' && row.host.deviceId && !isDeviceRevoked?.(row.host.deviceId),
  );
  const explicitBotId = routeBotId?.trim() || '';
  let botId = explicitBotId;
  if (!botId && sessionId) {
    let matched: HostedRemoteCollectionItem | null = null;
    for (const row of activeRows) {
      if (companionRowConversationSessionId(row) !== sessionId) continue;
      if (!matched || isBetterTeammateRow(row, matched, isDeviceOnline, hasCurrentReply)) matched = row;
    }
    botId = matched?.item.ref.id ?? '';
  }
  if (!botId) return null;

  if (cloudSupported) {
    const actor = cloudActors.find(
      (candidate) => candidate.kind === 'bot' && candidate.externalId === botId && !!candidate.homeDeviceId,
    );
    if (actor?.homeDeviceId && !isDeviceRevoked?.(actor.homeDeviceId)) {
      const homeRow = activeRows.find(
        (row) => row.item.ref.id === botId && row.host.deviceId === actor.homeDeviceId,
      );
      const homeSessionId = homeRow ? companionRowConversationSessionId(homeRow) : null;
      return {
        deviceId: actor.homeDeviceId,
        botId,
        ...(homeRow?.host.deviceName ? { deviceName: homeRow.host.deviceName } : {}),
        ...(homeSessionId ? { sessionId: homeSessionId } : {}),
      };
    }
  }

  if (!sessionId) return null;
  let best: HostedRemoteCollectionItem | null = null;
  for (const row of activeRows) {
    if (row.item.ref.id !== botId || companionRowConversationSessionId(row) !== sessionId) continue;
    if (!best || isBetterTeammateRow(row, best, isDeviceOnline, hasCurrentReply)) best = row;
  }
  if (!best) return null;
  return {
    deviceId: best.host.deviceId,
    deviceName: best.host.deviceName,
    botId,
    sessionId,
  };
}

export function mergeCompanionHomeRows(
  memoryRows: readonly HostedRemoteCollectionItem[],
  diskRows: readonly HostedRemoteCollectionItem[],
): readonly HostedRemoteCollectionItem[] {
  if (!memoryRows.length) return diskRows;
  if (!diskRows.length || memoryRows === diskRows) return memoryRows;
  const memoryKeys = new Set(memoryRows.map(row => row.key));
  const missing = diskRows.filter(row => !memoryKeys.has(row.key));
  return missing.length ? [...memoryRows, ...missing] : memoryRows;
}

export function readCachedCompanionHomeTarget(
  sessionId: string,
  routeBotId: string | null | undefined,
  isDeviceOnline: (deviceId: string) => boolean | null | undefined,
  collectionOwner?: string,
  connection?: RemoteCollectionConnection,
): ResolvedCompanionHomeTarget | null {
  if (!sessionId && !routeBotId) return null;
  const owner = getMobileAuthOwner();
  if (!owner.accountId || owner.switching) return null;
  if (collectionOwner && !collectionOwner.startsWith(`${owner.accountId}:`)) return null;
  const realm = getActiveMobileSessionRealm();
  const cloud = peekCachedCloudHome(owner.accountId, realm);
  const diskRows = peekRemoteResourceSnapshot(owner.accountId)?.items[TEAMMATES_COLLECTION_ID] ?? [];
  const memoryRows = collectionOwner
    ? peekRemoteCollectionCache(collectionOwner, TEAMMATES_COLLECTION_ID)
    : peekRemoteCollectionCacheForAccount(owner.accountId, TEAMMATES_COLLECTION_ID);
  const resolved = resolveCompanionHomeTarget({
    sessionId,
    routeBotId,
    cloudSupported: cloud?.supported === true,
    cloudActors: cloud?.actors ?? [],
    teammateRows: mergeCompanionHomeRows(memoryRows, diskRows),
    connection,
    replyEpochs: collectionOwner ? peekRemoteCollectionReplies(collectionOwner, TEAMMATES_COLLECTION_ID) : undefined,
    isDeviceOnline,
    isDeviceRevoked: (deviceId) => revokedDevicesStore.has(deviceId),
  });
  if (resolved?.sessionId || !sessionId) return resolved;
  const remembered = rememberedCompanionSessions.get(
    rememberedSessionKey(owner.accountId, owner.generation, sessionId),
  );
  if (!remembered || revokedDevicesStore.has(remembered.deviceId)) return resolved;
  if (resolved) {
    if (resolved.botId === remembered.botId && resolved.deviceId === remembered.deviceId) {
      return {
        ...resolved,
        sessionId: remembered.sessionId,
        ...(resolved.deviceName ? {} : remembered.deviceName ? { deviceName: remembered.deviceName } : {}),
      };
    }
    return resolved;
  }
  const cloudActor = cloud?.supported === true
    ? cloud.actors.find((candidate) => candidate.kind === 'bot' && candidate.externalId === remembered.botId && !!candidate.homeDeviceId)
    : undefined;
  if (cloudActor?.homeDeviceId && cloudActor.homeDeviceId !== remembered.deviceId) {
    if (revokedDevicesStore.has(cloudActor.homeDeviceId)) return null;
    return { deviceId: cloudActor.homeDeviceId, botId: remembered.botId };
  }
  return remembered;
}

export interface CompanionHomeMoveInput {
  linkedDeviceId?: string | null;
  listedDeviceId?: string | null;
  listedCanonicalDeviceId?: string | null;
  sessionDeviceId?: string | null;
  originDeviceName?: string | null;
  targetDeviceId: string;
  knownOnTarget: boolean;
  canonicalizeDeviceId?: (deviceId: string | null | undefined, deviceName?: string | null) => string | null;
}

export function evaluateCompanionHomeMove(input: CompanionHomeMoveInput): {
  movedAcrossDevices: boolean;
  canonicalOriginDeviceId: string | null;
} {
  const target = input.canonicalizeDeviceId?.(input.targetDeviceId) || input.targetDeviceId;
  const linked = input.linkedDeviceId?.trim() || null;
  const listed = input.listedDeviceId?.trim() || null;
  const listedCanonical = input.listedCanonicalDeviceId?.trim() || null;
  const rawOrigin = linked || listed || input.sessionDeviceId?.trim() || null;
  const canonicalOrigin = rawOrigin === target
    ? target
    : input.canonicalizeDeviceId?.(rawOrigin, input.originDeviceName)
      || ((!linked || linked === listed) && listedCanonical)
      || rawOrigin;
  const movedAcrossDevices = Boolean(
    (canonicalOrigin && canonicalOrigin !== target)
    || (!canonicalOrigin && !input.knownOnTarget),
  );
  return { movedAcrossDevices, canonicalOriginDeviceId: canonicalOrigin };
}

export function resolveCompanionEntrySessionId(input: {
  sessionId: string;
  target: ResolvedCompanionHomeTarget;
  linkedDeviceId?: string | null;
  listedSession?: { deviceLinkDeviceId?: string; canonicalDeviceId?: string } | null;
  sessionDeviceId?: string | null;
  originDeviceName?: string | null;
  canonicalizeDeviceId?: CompanionHomeMoveInput['canonicalizeDeviceId'];
  resolvedSessionId?: string | null;
}): string | null {
  const { sessionId, target, listedSession } = input;
  const knownOnTarget = listedSession?.deviceLinkDeviceId === target.deviceId
    || listedSession?.canonicalDeviceId === target.deviceId;
  const { movedAcrossDevices } = evaluateCompanionHomeMove({
    linkedDeviceId: input.linkedDeviceId,
    listedDeviceId: listedSession?.deviceLinkDeviceId,
    listedCanonicalDeviceId: listedSession?.canonicalDeviceId,
    sessionDeviceId: input.sessionDeviceId,
    originDeviceName: input.originDeviceName,
    targetDeviceId: target.deviceId,
    knownOnTarget,
    canonicalizeDeviceId: input.canonicalizeDeviceId,
  });
  if (!movedAcrossDevices) return sessionId;
  return target.sessionId || input.resolvedSessionId || (knownOnTarget ? sessionId : null);
}
