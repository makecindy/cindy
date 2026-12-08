import { describe, expect, it } from 'vitest';

import {
  isOfficialCommunityGroupAddress,
  officialCommunityGroupAddress,
  officialCommunityGroupDeepLink,
  officialCommunityGroupShareUrl,
} from '../officialCommunityGroup.js';

/**
 * 测试价值
 * - 生产入口与可观察结果：officialCommunityGroupAddress / ShareUrl / DeepLink / isOfficialCommunityGroupAddress；
 *   桌面与手机端共用同一官方群公开地址与区域分享链接，且支持大小写/空白归一化判定是否已加入。
 * - Bug／规则依据：docs/dev-rules/protocol-compatibility/bot-group-invite-public-link.md（CN 与 Global 域名分区绑定）。
 * - 现有覆盖缺口：新增官方群公开地址单点配置模块，此前无测试覆盖。
 * - 最小失败输入：region='cn' 错用 share.cindy.app，或 publicAddress=' CINDY ' / null 判定失真。
 * - tier：unit（纯函数，无 I/O）。
 */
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
