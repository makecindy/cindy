import { PROVIDER_SHARE_LINK_TTL_MS } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';

import { PLUGIN_ENGINE_PROVIDER_PREFIX } from '@/session/pluginEngines';

import type { ShareGroupMember, ShareManagementShare } from './providerShareManagement';

export const SHARE_LINK_WATCH_MS = PROVIDER_SHARE_LINK_TTL_MS + 2 * 60_000;

export function isPhoneManageableProvider(providerId: string): boolean {
  return !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX);
}

export function sharedProviderRows(shares: readonly ShareManagementShare[]): ShareManagementShare[] {
  return shares
    .filter((share) => isPhoneManageableProvider(share.providerId)
      && (share.members.length > 0 || share.requests.length > 0))
    .sort((a, b) => Number(b.requests.length > 0) - Number(a.requests.length > 0)
      || a.providerLabel.localeCompare(b.providerLabel)
      || a.providerId.localeCompare(b.providerId));
}

export type ShareLinkGate = 'ready' | 'checking' | 'missing' | 'disconnected' | 'invocation-off';

export function shareLinkGate(input: { catalogReady: boolean; provider: ProviderView | undefined }): ShareLinkGate {
  if (!input.catalogReady) return 'checking';
  const provider = input.provider;
  if (!provider || provider.removed) return 'missing';
  if (!provider.connected || provider.suspended) return 'disconnected';
  return provider.remoteInvocationEnabled === true ? 'ready' : 'invocation-off';
}

export function shareableProviders(providers: readonly ProviderView[]): ProviderView[] {
  return providers.filter((provider) => isPhoneManageableProvider(provider.id)
    && !provider.subscriptionPoolAlias
    && shareLinkGate({ catalogReady: true, provider }) === 'ready');
}

export function sharesClaudeLoginEmail(provider: Pick<ProviderView, 'id' | 'source' | 'auth'> | undefined): boolean {
  if (!provider || provider.auth?.method !== 'oauth') return false;
  return provider.auth.native === 'claude' || (provider.source === 'builtin' && provider.id === 'anthropic');
}

export function providerHasGroup(provider: ProviderView | undefined): boolean {
  const group = (provider as { group?: unknown } | undefined)?.group;
  if (!group || typeof group !== 'object' || Array.isArray(group)) return false;
  const members = (group as { members?: unknown }).members;
  return Array.isArray(members) && members.length > 0;
}

export function formatShareCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

export type ShareMemberStatusTone = 'ready' | 'busy' | 'muted' | 'off';

export function shareMemberStatus(member: ShareGroupMember, nowMs: number): {
  key: string;
  count?: number;
  resetAtMs?: number;
  tone: ShareMemberStatusTone;
} {
  switch (member.state) {
    case 'available':
      return member.running > 0
        ? { key: 'runningCount', count: member.running, tone: 'busy' }
        : { key: 'status.idle', tone: 'ready' };
    case 'full':
      return { key: 'status.full', tone: 'busy' };
    case 'paused':
      return { key: 'status.paused', tone: 'muted' };
    case 'cooling':
      if (!member.quotaExhausted) return { key: 'status.cooling', tone: 'muted' };
      return member.quotaResetAtMs !== null && member.quotaResetAtMs > nowMs
        ? { key: 'status.quotaExhausted', resetAtMs: member.quotaResetAtMs, tone: 'muted' }
        : { key: 'status.quotaExhausted', tone: 'muted' };
    case 'offline':
      return { key: 'status.offline', tone: 'off' };
    default:
      return { key: `status.unavailable.${member.reason ?? 'disconnected'}`, tone: 'off' };
  }
}
