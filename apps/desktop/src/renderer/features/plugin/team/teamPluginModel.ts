import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { MyPluginFilter } from '../../../../shared/pluginContributions';
import type { PersonalPluginSummary } from '../../../../shared/pluginAuthor';

const TEAM_ICON_URL_TTL_MS = 4 * 60_000;
const TEAM_ICON_URL_LIMIT = 256;
let teamIconOwnerKey = '';
const teamIconUrlCache = new Map<string, { url: string; cachedAt: number }>();

function scopedTeamIconUrlCache(): Map<string, { url: string; cachedAt: number }> {
  const owner = getDataOwnerGeneration();
  const key = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  if (key !== teamIconOwnerKey) {
    teamIconOwnerKey = key;
    teamIconUrlCache.clear();
  }
  return teamIconUrlCache;
}

function teamPluginIconRelease(plugin: PersonalPluginSummary) {
  if (plugin.currentRelease?.icon?.url) return plugin.currentRelease;
  if (plugin.pendingRelease?.icon?.url) return plugin.pendingRelease;
  return null;
}

function teamPluginIconCacheKey(plugin: PersonalPluginSummary): string | null {
  const release = teamPluginIconRelease(plugin);
  if (!release?.icon?.url) return null;
  return JSON.stringify([plugin.id, release.id, release.version, release.sha256 ?? null]);
}

export type TeamMarketState =
  | { state: 'available'; version: string }
  | { state: 'not_listed' | 'disabled' | 'archived' };

export function teamMarketState(plugin: PersonalPluginSummary): TeamMarketState {
  if (plugin.status === 'archived') return { state: 'archived' };
  if (!plugin.currentRelease) return { state: 'not_listed' };
  if (plugin.status === 'disabled') return { state: 'disabled' };
  return { state: 'available', version: plugin.currentRelease.version };
}

export function teamPendingRelease(plugin: Pick<PersonalPluginSummary, 'pendingRelease' | 'latestRelease'>) {
  if (plugin.pendingRelease) return plugin.pendingRelease;
  return plugin.latestRelease?.reviewStatus === 'pending' ? plugin.latestRelease : null;
}

export function matchesTeamFilter(plugin: PersonalPluginSummary, filter: MyPluginFilter): boolean {
  switch (filter) {
    case 'pending':
      return teamPendingRelease(plugin) !== null;
    case 'needs_action':
      return plugin.latestRelease?.reviewStatus === 'rejected';
    case 'published':
      return plugin.status === 'active' && Boolean(plugin.currentRelease);
    default:
      return true;
  }
}

export function matchesTeamQuery(plugin: PersonalPluginSummary, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return plugin.name.toLocaleLowerCase().includes(needle) || plugin.ghostId.toLocaleLowerCase().includes(needle);
}

export function teamLatestStateKey(plugin: PersonalPluginSummary): string | null {
  const latest = plugin.latestRelease;
  if (!latest?.reviewStatus) return null;
  if (latest.reviewStatus === 'approved' && plugin.currentRelease?.id === latest.id) {
    if (plugin.status === 'active') return 'review.published';
    if (plugin.status === 'disabled') return 'market.disabled';
  }
  return `review.${latest.reviewStatus}`;
}

export function teamListingActions(plugin: PersonalPluginSummary): {
  canDelist: boolean;
  canList: boolean;
  delistedByAdmin: boolean;
} {
  const delistedByAdmin = plugin.status === 'disabled' && plugin.disabledByAdmin === true;
  return {
    canDelist: plugin.status === 'active' && Boolean(plugin.currentRelease),
    canList: plugin.status === 'disabled' && !delistedByAdmin &&
      plugin.currentRelease?.reviewStatus === 'approved',
    delistedByAdmin,
  };
}

export function teamPluginIconUrl(plugin: PersonalPluginSummary): string | undefined {
  const release = teamPluginIconRelease(plugin);
  const url = release?.icon?.url;
  const key = teamPluginIconCacheKey(plugin);
  if (!url || !key) return undefined;
  const cache = scopedTeamIconUrlCache();
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.cachedAt < TEAM_ICON_URL_TTL_MS) {
    return cached.url;
  }
  cache.delete(key);
  cache.set(key, { url, cachedAt: now });
  while (cache.size > TEAM_ICON_URL_LIMIT) cache.delete(cache.keys().next().value!);
  return url;
}

export function forgetTeamPluginIconUrl(plugin: PersonalPluginSummary): void {
  const key = teamPluginIconCacheKey(plugin);
  if (key) scopedTeamIconUrlCache().delete(key);
}

export function __resetTeamPluginIconUrlCacheForTest(): void {
  teamIconOwnerKey = '';
  teamIconUrlCache.clear();
}

export function teamLocalBlocker(
  plugin: Pick<PersonalPluginSummary, 'pendingRelease' | 'latestRelease' | 'currentRelease'>,
  localVersion: string,
): { key: string; version: string } | null {
  const pending = teamPendingRelease(plugin);
  if (pending) {
    return { key: `unavailable.${pending.version === localVersion ? 'teamReviewing' : 'teamOtherReviewing'}`, version: pending.version };
  }
  return plugin.latestRelease?.version === localVersion || plugin.currentRelease?.version === localVersion
    ? { key: 'errors.VERSION_ALREADY_SUBMITTED', version: localVersion }
    : null;
}
