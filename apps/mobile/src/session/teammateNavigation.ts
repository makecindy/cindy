import { resolveRemoteText } from '@cindy/device-link';
import { CLOUD_ROW_REVISION } from '@/chat/cloudCompanion';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import type { LastTeammateIdentity } from './homeViewPreferenceStore';
import { teammateLatestAt } from './teammateUnread';
import type { RemoteSession } from './types';

export function teammateSessionPreview(hosted: HostedRemoteCollectionItem, userId: string, locale: string): RemoteSession | null {
  const target = hosted.item.links.find(link => link.rel === 'conversation')?.target;
  if (hosted.item.ref.kind !== 'bot' || target?.kind !== 'session' || !target.sessionId) return null;
  return {
    id: target.sessionId, userId, source: 'bot', title: resolveRemoteText(hosted.item.display.title, locale),
    cacheSeeded: true, workingDir: null, workspaceKind: 'dialogue', model: '', effort: '',
    permissionMode: 'ask', fastMode: false, agentKind: 'cc', status: 'active', userSendAt: null,
    createdAt: '', updatedAt: '',
  };
}

export function teammateIdentity(hosted: HostedRemoteCollectionItem): LastTeammateIdentity | null {
  return hosted.item.ref.kind === 'bot' ? {
    deviceId: hosted.host.deviceId, collectionId: hosted.item.ref.collectionId,
    resourceKind: 'bot', resourceId: hosted.item.ref.id,
  } : null;
}
export function teammateResourceRoute(hosted: HostedRemoteCollectionItem, locale: string, settings?: 'capabilities') {
  const conversation = hosted.item.links.find(link => link.rel === 'conversation')?.target;
  if (hosted.item.ref.kind === 'bot' && conversation?.kind === 'session') return {
    pathname: '/sessions/[sessionId]' as const,
    params: {
      sessionId: conversation.sessionId,
      deviceId: hosted.host.deviceId, deviceName: hosted.host.deviceName,
      resourceCollectionId: hosted.item.ref.collectionId,
      resourceId: hosted.item.ref.id, resourceKind: hosted.item.ref.kind,
      ...(settings ? { companionSettings: settings } : {}),
    },
  };
  return {
    pathname: '/resources/[collectionId]/[resourceId]' as const,
    params: {
      collectionId: hosted.item.ref.collectionId,
      deviceId: hosted.host.deviceId, deviceName: hosted.host.deviceName,
      resourceId: hosted.item.ref.id, resourceKind: hosted.item.ref.kind,
      title: resolveRemoteText(hosted.item.display.title, locale),
    },
  };
}

export function cloudCompanionRoute(hosted: HostedRemoteCollectionItem, actorId: string, locale: string) {
  return {
    pathname: '/companions/cloud/[actorId]' as const,
    params: {
      actorId, botId: hosted.item.ref.id,
      deviceId: hosted.host.deviceId, deviceName: hosted.host.deviceName,
      title: resolveRemoteText(hosted.item.display.title, locale),
    },
  };
}

export function hasTeammateConversation(row: HostedRemoteCollectionItem): boolean {
  return row.item.links.some(
    link => link.rel === 'conversation' && link.target.kind === 'session' && Boolean(link.target.sessionId),
  );
}

export function withTeammateConversationSession(
  row: HostedRemoteCollectionItem,
  sessionId: string,
): HostedRemoteCollectionItem {
  if (!sessionId || hasTeammateConversation(row)) return row;
  return {
    ...row,
    item: {
      ...row.item,
      links: [...row.item.links, { rel: 'conversation', target: { kind: 'session', sessionId } }],
    },
  };
}

export function shouldOpenCloudCompanionRoute(
  row: HostedRemoteCollectionItem,
  options: {
    cloudSupported: boolean;
    hasCloudActor: boolean;
    online: boolean;
    pending?: boolean;
    hasCachedConversation?: boolean;
  },
): boolean {
  if (!options.cloudSupported || !options.hasCloudActor) return false;
  const hasConversation = hasTeammateConversation(row) || options.hasCachedConversation === true;
  if (row.item.revision === CLOUD_ROW_REVISION) {
    return options.online || options.pending !== true || !hasConversation;
  }
  if (options.online) return false;
  if (!hasConversation) return true;
  return options.pending !== true;
}

export function staleCompanionChatCount(routes: readonly { name: string; params?: unknown }[], botId: string, deviceId: string): number {
  let count = 0;
  for (let index = routes.length - 2; index >= 0; index--) {
    const route = routes[index]!;
    const params = route.params as { resourceId?: string; deviceId?: string } | undefined;
    if (!['sessions/[sessionId]', 'resources/[collectionId]/[resourceId]'].includes(route.name)
      || params?.resourceId !== botId || params?.deviceId !== deviceId) break;
    count += 1;
  }
  return count;
}

export function homeDismissCount(routes: readonly { name: string; params?: unknown }[]): number | null {
  for (let index = routes.length - 1; index >= 0; index--) {
    const route = routes[index];
    if (route.name === 'devices/index' || route.name === 'index') return routes.length - 1 - index;
  }
  return null;
}
export function hostSupportsTeammatePin(row: HostedRemoteCollectionItem): boolean {
  return row.item.ref.kind === 'bot' && typeof row.item.display.pinned === 'boolean';
}

export interface TeammatePinState {
  pinned: boolean;
  pinnedAt: number;
}

export function hostTeammatePinState(row: HostedRemoteCollectionItem): TeammatePinState {
  const pinned = row.item.display.pinned === true;
  const pinnedAt = pinned && typeof row.item.display.pinnedAt === 'number' && Number.isFinite(row.item.display.pinnedAt) && row.item.display.pinnedAt > 0
    ? row.item.display.pinnedAt
    : 0;
  return { pinned, pinnedAt };
}

export function comparePinnedTeammateRows<T extends { row: HostedRemoteCollectionItem }>(
  left: T,
  right: T,
  pinOf: (entry: T) => TeammatePinState,
): number {
  const leftPin = pinOf(left);
  const rightPin = pinOf(right);
  const pinnedDiff = Number(rightPin.pinned) - Number(leftPin.pinned);
  if (pinnedDiff !== 0) return pinnedDiff;
  if (leftPin.pinned && rightPin.pinned) {
    const pinnedAtDiff = rightPin.pinnedAt - leftPin.pinnedAt;
    if (pinnedAtDiff !== 0) return pinnedAtDiff;
  }
  return (teammateLatestAt(right.row.item.display) ?? 0) - (teammateLatestAt(left.row.item.display) ?? 0)
    || left.row.key.localeCompare(right.row.key);
}

export function orderedTeammates(items: readonly HostedRemoteCollectionItem[], query: string, locale: string) {
  const needle = query.normalize('NFKC').trim().toLocaleLowerCase(locale);
  const unique = new Map<string, HostedRemoteCollectionItem>();
  for (const row of items) {
    const identity = teammateIdentity(row);
    if (!identity) continue;
    const title = resolveRemoteText(row.item.display.title, locale);
    if (needle && !title.normalize('NFKC').toLocaleLowerCase(locale).includes(needle)) continue;
    unique.set(JSON.stringify(identity), row);
  }
  return [...unique.values()].sort((a, b) => comparePinnedTeammateRows({ row: a }, { row: b }, (entry) => hostTeammatePinState(entry.row)));
}
