import type { ProviderView } from '@cindy/model-providers/registry';

import { PLUGIN_ENGINE_PROVIDER_PREFIX, type MobilePluginEngine } from '@/session/pluginEngines';

import type { ShareGroupMember, ShareManagementShare } from './providerShareManagement';

export const SHARE_LINK_WATCH_MS = 7 * 60_000;

export function sharedProviderRows(shares: readonly ShareManagementShare[]): ShareManagementShare[] {
  return shares
    .filter((share) => share.members.length > 0 || share.requests.length > 0 || (share.links?.length ?? 0) > 0)
    .sort((a, b) => Number(b.requests.length > 0) - Number(a.requests.length > 0)
      || a.providerLabel.localeCompare(b.providerLabel)
      || a.providerId.localeCompare(b.providerId));
}

export type ShareLinkGate = 'ready' | 'checking' | 'missing' | 'disconnected' | 'invocation-off' | 'unsupported';

export function shareLinkGate(input: { catalogReady: boolean; provider: ProviderView | undefined }): ShareLinkGate {
  if (!input.catalogReady) return 'checking';
  const provider = input.provider;
  if (!provider || provider.removed) return 'missing';
  if (!provider.connected || provider.suspended) return 'disconnected';
  return provider.remoteInvocationEnabled === true ? 'ready' : 'invocation-off';
}

export function pluginEngineShareLinkGate(input: {
  catalogReady: boolean;
  engine: Pick<MobilePluginEngine, 'availability' | 'remoteUse'> | undefined;
}): ShareLinkGate {
  if (!input.catalogReady) return 'checking';
  const engine = input.engine;
  if (!engine) return 'missing';
  if (engine.availability.state === 'unavailable') return 'disconnected';
  if (engine.remoteUse?.shareSupported !== true) return 'unsupported';
  return engine.remoteUse?.enabled === true ? 'ready' : 'invocation-off';
}

export function shareableProviders(providers: readonly ProviderView[]): ProviderView[] {
  return providers.filter((provider) => !provider.id.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)
    && !provider.subscriptionPoolAlias
    && shareLinkGate({ catalogReady: true, provider }) === 'ready');
}

export function shareablePluginEngines(engines: readonly MobilePluginEngine[]): MobilePluginEngine[] {
  return engines.filter((engine) => !engine.accountProviderOf
    && pluginEngineShareLinkGate({ catalogReady: true, engine }) === 'ready');
}

export interface ShareableProviderOption {
  id: string;
  name: string;
}

export function shareableProviderOptions(
  providers: readonly ProviderView[],
  engines: readonly MobilePluginEngine[],
): ShareableProviderOption[] {
  const seen = new Set<string>();
  const options: ShareableProviderOption[] = [];
  for (const provider of shareableProviders(providers)) {
    if (seen.has(provider.id)) continue;
    seen.add(provider.id);
    options.push({ id: provider.id, name: provider.name });
  }
  for (const engine of shareablePluginEngines(engines)) {
    if (seen.has(engine.providerId)) continue;
    seen.add(engine.providerId);
    options.push({ id: engine.providerId, name: engine.name });
  }
  return options;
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
  if (remainingMs <= 0) return t('providerShare.manage.link.expired');
  if (remainingMs >= 60 * 60_000) {
    const totalMinutes = Math.ceil(remainingMs / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0
      ? t('providerShare.manage.link.expiresInHours', { hours })
      : t('providerShare.manage.link.expiresInHoursMinutes', { hours, minutes });
  }
  return t('providerShare.manage.link.expiresIn', { time: formatShareCountdown(remainingMs) });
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
