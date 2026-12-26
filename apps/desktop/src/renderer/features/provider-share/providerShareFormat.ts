import type { ProviderShareReceived, ProviderShareRequestItem, ProviderShareUnusedLink } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';

import { formatCompactTokens, formatTurnCostMoney } from '@/lib/usageFormat';

import {
  PROVIDER_SHARE_AGENT_DEVICE_PREFIX,
  type ProviderShareMoney,
  type ProviderShareMemberView,
  type ProviderShareOwnedView,
  type ProviderShareOwnerState,
  type ProviderShareReshareView,
} from '../../../shared/providerShare';

export type ProviderShareGate = 'on' | 'remote-off' | 'invocation-off';

export function providerShareGate(input: {
  remoteControlEnabled: boolean | null;
  invocationEnabled: boolean;
}): ProviderShareGate {
  if (input.remoteControlEnabled === false) return 'remote-off';
  return input.invocationEnabled ? 'on' : 'invocation-off';
}

export function sharesClaudeLoginEmail(provider: Pick<ProviderView, 'id' | 'source' | 'auth'> | undefined): boolean {
  if (!provider || provider.auth.method !== 'oauth') return false;
  return provider.auth.native === 'claude' || (provider.source === 'builtin' && provider.id === 'anthropic');
}

export function providerShareAgentDeviceId(shareId: string): string {
  return `${PROVIDER_SHARE_AGENT_DEVICE_PREFIX}${shareId}`;
}

export function formatShareCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatShareExpiry(
  remainingMs: number,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (remainingMs <= 0) return t('providerShare.link.expired');
  if (remainingMs >= 60 * 60_000) {
    const totalMinutes = Math.ceil(remainingMs / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0
      ? t('providerShare.link.expiresInHours', { hours })
      : t('providerShare.link.expiresInHoursMinutes', { hours, minutes });
  }
  return t('providerShare.link.expiresIn', { time: formatShareCountdown(remainingMs) });
}

export function unusedLinksFromOwned(
  shares: readonly ProviderShareOwnedView[],
  nowMs = Date.now(),
): { supported: boolean; links: ProviderShareUnusedLink[] } {
  const supported = shares.some((share) => share.links !== undefined);
  const byId = new Map<string, ProviderShareUnusedLink>();
  for (const share of shares) {
    for (const link of share.links ?? []) {
      if (shareLinkRemainingMs(link.expiresAt, nowMs) <= 0) continue;
      if (!byId.has(link.linkId)) byId.set(link.linkId, link);
    }
  }
  const links = [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { supported, links };
}

export function shareLinkRemainingMs(expiresAt: string, nowMs: number): number {
  const expires = Date.parse(expiresAt);
  if (Number.isNaN(expires)) return 0;
  return Math.max(0, expires - nowMs);
}

export function formatShareTokens(tokens: number): string {
  return formatCompactTokens(Math.max(0, Math.round(tokens)));
}

export function formatShareMoney(money: ProviderShareMoney): string {
  return formatTurnCostMoney({
    amount: money.amount,
    currency: money.currency,
    approximate: true,
    kind: 'value-estimate',
  });
}

export function formatShareUnitPrice(money: ProviderShareMoney | null, tokens: number): string | null {
  if (!money || !(tokens > 0)) return null;
  return formatShareMoney({ ...money, amount: (money.amount / tokens) * 1_000_000 });
}

export function shareAvatarInitial(displayName: string): string {
  const first = Array.from(displayName.trim())[0];
  return first ? first.toLocaleUpperCase() : '?';
}

export function pendingRequestCountByProvider(
  requests: readonly { providerId: string }[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const request of requests) {
    counts.set(request.providerId, (counts.get(request.providerId) ?? 0) + 1);
  }
  return counts;
}

export interface ProviderSharePendingRequest {
  request: ProviderShareRequestItem;
  share: { shareId: string; providerId: string; providerLabel: string };
  hostDeviceId?: string;
  quiet?: boolean;
}

function byRequestTime(a: ProviderSharePendingRequest, b: ProviderSharePendingRequest): number {
  return Date.parse(a.request.createdAt) - Date.parse(b.request.createdAt);
}

export function pendingRequestsFromOwned(
  shares: readonly ProviderShareOwnedView[],
): ProviderSharePendingRequest[] {
  const items: ProviderSharePendingRequest[] = [];
  for (const share of shares) {
    for (const request of share.requests) {
      items.push({
        request,
        share: { shareId: share.shareId, providerId: share.providerId, providerLabel: share.providerLabel },
      });
    }
  }
  return items.sort(byRequestTime);
}

export function pendingRequestsFromOwnerState(state: ProviderShareOwnerState): ProviderSharePendingRequest[] {
  if (!state.ready) return [];
  const quiet = new Set(state.quietRequestIds ?? []);
  const local = pendingRequestsFromOwned(state.shares).map((item) =>
    quiet.has(item.request.requestId) ? { ...item, quiet: true } : item);
  const localIds = new Set(local.map((item) => item.request.requestId));
  const watched = (state.watchedRequests ?? [])
    .filter((item) => item.hostDeviceId && !localIds.has(item.request.requestId))
    .map((item) => ({ request: item.request, share: item.share, hostDeviceId: item.hostDeviceId }));
  return [...local, ...watched].sort(byRequestTime);
}

export interface ProviderSharePendingReshare {
  reshare: ProviderShareReshareView;
  owner: Pick<ProviderShareMemberView, 'memberId' | 'displayName' | 'avatarUrl' | 'note'>;
  share: { shareId: string; providerId: string; providerLabel: string };
}

export function pendingResharesFromOwned(
  shares: readonly ProviderShareOwnedView[],
): ProviderSharePendingReshare[] {
  const items: ProviderSharePendingReshare[] = [];
  for (const share of shares) {
    for (const member of share.members) {
      for (const reshare of member.reshares ?? []) {
        if (reshare.state !== 'pending') continue;
        items.push({
          reshare,
          owner: { memberId: member.memberId, displayName: member.displayName, avatarUrl: member.avatarUrl, note: member.note },
          share: { shareId: share.shareId, providerId: share.providerId, providerLabel: share.providerLabel },
        });
      }
    }
  }
  return items.sort((a, b) => a.reshare.requestedAt - b.reshare.requestedAt);
}

export type ProviderShareJoinErrorKind = 'used' | 'self' | 'member' | 'region' | 'invalid' | 'error';

export function providerShareJoinErrorKind(code: string | null | undefined): ProviderShareJoinErrorKind {
  switch (code) {
    case 'PROVIDER_SHARE_LINK_USED':
    case 'PROVIDER_SHARE_LINK_EXPIRED':
    case 'NOT_FOUND':
      return 'used';
    case 'PROVIDER_SHARE_SELF':
      return 'self';
    case 'PROVIDER_SHARE_ALREADY_MEMBER':
      return 'member';
    case 'REGION_MISMATCH':
    case 'PROVIDER_SHARE_CROSS_REGION_DISABLED':
      return 'region';
    case 'INVALID_PARAMS':
      return 'invalid';
    default:
      return 'error';
  }
}

export function diffReceivedShares(
  previous: readonly ProviderShareReceived[],
  next: readonly ProviderShareReceived[],
): { changed: string[]; removed: string[]; revoked: string[] } {
  const nextById = new Map(next.map((share) => [share.shareId, share]));
  const changed: string[] = [];
  const removed: string[] = [];
  const revoked: string[] = [];
  for (const before of previous) {
    const after = nextById.get(before.shareId);
    if (!after) {
      removed.push(before.shareId);
      continue;
    }
    const identityChanged = after.status !== before.status ||
      after.memberId !== before.memberId ||
      after.providerId !== before.providerId ||
      after.hostDeviceId !== before.hostDeviceId ||
      after.owner.region !== before.owner.region;
    if (
      identityChanged ||
      after.hostOnline !== before.hostOnline ||
      after.hostCapable !== before.hostCapable
    ) {
      changed.push(after.shareId);
    }
    if (identityChanged) revoked.push(after.shareId);
  }
  return { changed, removed, revoked };
}
