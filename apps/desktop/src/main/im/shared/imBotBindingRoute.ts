import type { ImCompanionLane } from './types';

export type ImCompanionSessionTarget =
  | { kind: 'canonical' }
  | { kind: 'channel'; routeKey: string; title: string };

export type ImCompanionSessionResult =
  | { ok: true; sessionId: string; created: boolean }
  | { ok: false; errorCode: string; message: string };

export interface ImCompanionRouteDeps {
  readBinding(botContextId: string, chatId?: string): string | null;
  resolveSession(input: {
    botId: string;
    target: ImCompanionSessionTarget;
    create: boolean;
  }): Promise<ImCompanionSessionResult | null>;
  archiveLane(routeKey: string, botId?: string): Promise<string[]>;
  prepareSend?(sessionId: string, signal?: AbortSignal): Promise<string | null>;
}

export function companionConnectionRouteKeyPrefix(channel: string, botContextId: string): string {
  return `im:${channel}:${botContextId}:`;
}

export function companionLaneRouteKey(
  channel: string,
  botContextId: string,
  lane: Exclude<ImCompanionLane, { kind: 'owner-dm' }>,
): string {
  const prefix = companionConnectionRouteKeyPrefix(channel, botContextId);
  if (lane.kind === 'direct-topic') return prefix + 'p:' + lane.userId + ':' + lane.scopeKey;
  if (lane.kind === 'guest-dm') return `${prefix}dm:${lane.userId}`;
  return lane.threadId ? `${prefix}g:${lane.chatId}:t:${lane.threadId}` : `${prefix}g:${lane.chatId}`;
}

export function hasFeishuPrivateTopicPrefix(scope?: string | null): boolean {
  return !!scope && (scope.startsWith('feishu-topic:') || scope.startsWith('feishu-root:'));
}

export function isFeishuPrivateTopic(scope?: string | null): scope is string {
  return !!scope && /^feishu-(?:topic:om_[A-Za-z0-9_-]+:omt_[A-Za-z0-9_-]+|root:om_[A-Za-z0-9_-]+):oc_[A-Za-z0-9_-]+$/.test(scope);
}

export function feishuLaneFromRoute(botContextId: string, routeKey: string, ownerUserId?: string): string | undefined {
  const prefix = companionConnectionRouteKeyPrefix('feishu', botContextId);
  if (!routeKey.startsWith(prefix)) return undefined;
  const privateTopic = /^p:(ou_[A-Za-z0-9_-]+):(.+)$/.exec(routeKey.slice(prefix.length));
  if (privateTopic && isFeishuPrivateTopic(privateTopic[2])) return privateTopic[1] === ownerUserId ? privateTopic[2] : undefined;
  const match = /^g:([A-Za-z0-9_-]+)(?::t:([A-Za-z0-9_-]+))?$/.exec(routeKey.slice(prefix.length));
  return match ? 'g/' + match[1] + (match[2] ? '/' + match[2] : '') : undefined;
}

type ParsedLane = { kind: 'guest-dm' | 'group' | 'topic'; chatId: string; threadId: string | null };

export function parseLaneRouteKey(prefix: string, routeKey: string | null): ParsedLane | null {
  if (!routeKey || !routeKey.startsWith(prefix)) return null;
  const rest = routeKey.slice(prefix.length);
  if (rest.startsWith('dm:')) {
    const userId = rest.slice(3);
    return userId ? { kind: 'guest-dm', chatId: userId, threadId: null } : null;
  }
  if (!rest.startsWith('g:')) return null;
  const group = rest.slice(2);
  const marker = group.indexOf(':t:');
  if (marker < 0) return group ? { kind: 'group', chatId: group, threadId: null } : null;
  const chatId = group.slice(0, marker);
  const threadId = group.slice(marker + 3);
  if (!chatId) return null;
  return threadId ? { kind: 'topic', chatId, threadId } : { kind: 'group', chatId, threadId: null };
}
