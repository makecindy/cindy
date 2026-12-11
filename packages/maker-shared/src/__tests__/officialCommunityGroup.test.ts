import { describe, expect, it } from 'vitest';

import {
  isOfficialCommunityGroupAddress,
  officialCommunityGroupAddress,
  officialCommunityGroupDeepLink,
  officialCommunityGroupShareUrl,
} from '../officialCommunityGroup.js';

describe('officialCommunityGroup', () => {
  it.each([
    { region: 'cn' as const, address: 'cindy', shareUrl: 'https://share.cindy.com.cn/g/cindy' },
    { region: 'global' as const, address: 'cindy', shareUrl: 'https://share.cindy.app/g/cindy' },
    { region: 'dev' as const, address: 'cindy', shareUrl: 'https://share.cindy.app/g/cindy' },
  ])('resolves region-bound address, share URL and deep link for $region', ({ region, address, shareUrl }) => {
    expect(officialCommunityGroupAddress(region)).toBe(address);
    expect(officialCommunityGroupShareUrl(region)).toBe(shareUrl);
    expect(officialCommunityGroupDeepLink(region)).toBe(`cindy://public-group/${address}`);
  });

  it('matches official group public addresses case-insensitively and rejects unrelated values', () => {
    expect(isOfficialCommunityGroupAddress('cindy', 'cn')).toBe(true);
    expect(isOfficialCommunityGroupAddress(' CINDY ', 'global')).toBe(true);
    expect(isOfficialCommunityGroupAddress('other-group', 'global')).toBe(false);
    expect(isOfficialCommunityGroupAddress(null, 'global')).toBe(false);
    expect(isOfficialCommunityGroupAddress(undefined, 'cn')).toBe(false);
  });
});
