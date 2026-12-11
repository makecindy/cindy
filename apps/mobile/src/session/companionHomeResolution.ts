import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { CLOUD_ROW_REVISION } from '@/chat/cloudCompanion';
import type { ChatActor } from '@/chat/chatServerClient';
import { getActiveMobileSessionRealm } from '@/config/env';
import { peekRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { peekCachedCloudHome, peekRemoteResourceSnapshot } from '@/device-link/remoteResourceCache';
import type { HostedRemoteCollectionItem, RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';

const TEAMMATES_COLLECTION_ID = 'teammates';

export interface ResolvedCompanionHomeTarget {
  deviceId: string;
  deviceName?: string;
  botId: string;
  sessionId?: string;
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
): boolean {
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
  isDeviceOnline: (deviceId: string) => boolean | null | undefined;
  isDeviceRevoked?: (deviceId: string) => boolean;
}): ResolvedCompanionHomeTarget | null {
  const {
    sessionId,
    routeBotId,
    cloudSupported,
    cloudActors,
    teammateRows,
    isDeviceOnline,
    isDeviceRevoked,
  } = input;
  const activeRows = teammateRows.filter(
    (row) => row.item.ref.kind === 'bot' && row.host.deviceId && !isDeviceRevoked?.(row.host.deviceId),
  );
  const explicitBotId = routeBotId?.trim() || '';
  let botId = explicitBotId;
  if (!botId && sessionId) {
    let matched: HostedRemoteCollectionItem | null = null;
    for (const row of activeRows) {
      if (companionRowConversationSessionId(row) !== sessionId) continue;
      if (!matched || isBetterTeammateRow(row, matched, isDeviceOnline)) matched = row;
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
    if (!best || isBetterTeammateRow(row, best, isDeviceOnline)) best = row;
  }
  if (!best) return null;
  return {
    deviceId: best.host.deviceId,
    deviceName: best.host.deviceName,
    botId,
    sessionId,
  };
}

export function readCachedCompanionHomeTarget(
  sessionId: string,
  routeBotId: string | null | undefined,
  isDeviceOnline: (deviceId: string) => boolean | null | undefined,
  collectionOwner?: string,
): ResolvedCompanionHomeTarget | null {
  if (!sessionId && !routeBotId) return null;
  const owner = getMobileAuthOwner();
  if (!owner.accountId || owner.switching) return null;
  const realm = getActiveMobileSessionRealm();
  const cloud = peekCachedCloudHome(owner.accountId, realm);
  const diskRows = peekRemoteResourceSnapshot(owner.accountId)?.items[TEAMMATES_COLLECTION_ID] ?? [];
  const memoryRows = collectionOwner ? peekRemoteCollectionCache(collectionOwner, TEAMMATES_COLLECTION_ID) : [];
  const teammateRows = memoryRows.length
    ? [...memoryRows, ...diskRows.filter((row) => !memoryRows.some((cached) => cached.key === row.key))]
    : diskRows;
  return resolveCompanionHomeTarget({
    sessionId,
    routeBotId,
    cloudSupported: cloud?.supported === true,
    cloudActors: cloud?.actors ?? [],
    teammateRows,
    isDeviceOnline,
    isDeviceRevoked: (deviceId) => revokedDevicesStore.has(deviceId),
  });
}
