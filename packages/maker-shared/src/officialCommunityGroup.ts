import type { CindyRegion } from './brandIdentity.js';

/**
 * Single source of truth for the official Cindy feedback & community group.
 *
 * Regions map independently so CN / Global can split into separate groups or
 * rotate to a successor group before hitting the 1,000-member Chat Server cap.
 */
export const OFFICIAL_COMMUNITY_GROUP_ADDRESS_BY_REGION: Readonly<Record<CindyRegion, string>> =
  Object.freeze({
    cn: 'cindy',
    global: 'cindy',
    dev: 'cindy',
  });

const SHARE_BASE_URL_BY_REGION: Readonly<Record<CindyRegion, string>> = Object.freeze({
  cn: 'https://share.cindy.com.cn',
  global: 'https://share.cindy.app',
  dev: 'https://share.cindy.app',
});

export function officialCommunityGroupAddress(region: CindyRegion = 'global'): string {
  return OFFICIAL_COMMUNITY_GROUP_ADDRESS_BY_REGION[region];
}

export function officialCommunityGroupShareUrl(region: CindyRegion = 'global'): string {
  return `${SHARE_BASE_URL_BY_REGION[region]}/g/${officialCommunityGroupAddress(region)}`;
}

export function officialCommunityGroupDeepLink(region: CindyRegion = 'global'): string {
  return `cindy://public-group/${officialCommunityGroupAddress(region)}`;
}

export function isOfficialCommunityGroupAddress(
  publicAddress: string | null | undefined,
  region: CindyRegion = 'global',
): boolean {
  if (typeof publicAddress !== 'string') return false;
  return publicAddress.trim().toLowerCase() === officialCommunityGroupAddress(region);
}
