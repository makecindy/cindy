/**
 * Projections of organization ("团队共享") plugins for the 「发布插件」 page (#1541). Wording and
 * columns follow the public-market rows; rules follow the enterprise console (#1504).
 */
import type { MyPluginFilter } from '../../../../shared/pluginContributions';
import type { PersonalPluginSummary } from '../../../../shared/pluginAuthor';

/** Same keys as the public rows: `contribution.market.*`. */
export type TeamMarketState =
  | { state: 'available'; version: string }
  | { state: 'not_listed' | 'disabled' | 'archived' };

export function teamMarketState(plugin: PersonalPluginSummary): TeamMarketState {
  if (plugin.status === 'archived') return { state: 'archived' };
  if (!plugin.currentRelease) return { state: 'not_listed' };
  if (plugin.status === 'disabled') return { state: 'disabled' };
  return { state: 'available', version: plugin.currentRelease.version };
}

/** A version waiting for review, if any. */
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

/**
 * Label key (under `contribution.`) for the latest submission, matching the public rows: the listed
 * version reads 「已上架」, or 「已下架」 once delisted by anyone (product prototype: 「0.8.0 · 已下架」).
 */
export function teamLatestStateKey(plugin: PersonalPluginSummary): string | null {
  const latest = plugin.latestRelease;
  if (!latest?.reviewStatus) return null;
  if (latest.reviewStatus === 'approved' && plugin.currentRelease?.id === latest.id) {
    if (plugin.status === 'active') return 'review.published';
    if (plugin.status === 'disabled') return 'market.disabled';
  }
  return `review.${latest.reviewStatus}`;
}

/**
 * Authors may delist; they may list again only after their own delisting and with an approved
 * current version. An administrator's delisting can only be undone by an administrator.
 */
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

/** Listed version icon; a never-listed plugin may show its pending version's icon. */
export function teamPluginIconUrl(plugin: PersonalPluginSummary): string | undefined {
  return plugin.currentRelease?.icon?.url ?? plugin.pendingRelease?.icon?.url ?? undefined;
}

/**
 * Why the installed version cannot be shared again, in the words of the publish dialog's rows
 * (product prototype): 「这个版本正在审核」 / 「0.3.0 正在审核」 while a version is under review, or
 * 「该版本已经提审…」 when the version was already submitted (approved, returned or cancelled) or is
 * the listed one. The key is under `contribution.`; the plugin detail and the dialog share it.
 */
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
