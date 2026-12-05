// Unit: 手机端群邀请的区域来源必须只有一个——安装包区域（BUILD_AUTH_REGION）。
// 生成链接、跨区判定、口令解析的兜底 base 都取这一处；用当前登录区服会出问题：
// 中国版登录国际区账号后，自己刚生成的 share.cindy.com.cn 链接会被判成跨区，
// 或者拿国内邀请去海外分享服务器换口令（greptile #14348 P1）。
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  build: 'cn' as 'cn' | 'global',
  // 故意与 build 不同：证明判定与解析都不看登录区服。
  realm: 'global' as 'cn' | 'global',
  missingShare: false,
}));

vi.mock('@/config/env', () => ({
  get BUILD_AUTH_REGION() { return h.build; },
  getActiveMobileSessionRealm: () => h.realm,
  getMobileEndpointForRealm: (realm: 'cn' | 'global', key: string) =>
    key === 'shareBaseUrl'
      ? (h.missingShare ? '' : realm === 'cn' ? 'https://share.cindy.com.cn' : 'https://share.cindy.app')
      : '',
}));

import { foreignChatInviteRegion, resolveChatInviteShare } from '@/chat/chatInviteShare';

const id = 'B'.repeat(32);
const token = 'C'.repeat(43);
const cnLink = `https://share.cindy.com.cn/chat-invite/${id}`;
const globalLink = `https://share.cindy.app/chat-invite/${id}`;

afterEach(() => { vi.unstubAllGlobals(); h.build = 'cn'; h.realm = 'global'; h.missingShare = false; });

it('中国版登录国际区账号：自己生成的国内链接不算跨区', () => {
  h.build = 'cn';
  h.realm = 'global';
  expect(foreignChatInviteRegion(cnLink)).toBeNull();
});

it('中国版登录国际区账号：海外链接仍判为跨区', () => {
  h.build = 'cn';
  h.realm = 'global';
  expect(foreignChatInviteRegion(globalLink)).toBe('global');
});

it('国际版登录国内账号：自己生成的海外链接不算跨区', () => {
  h.build = 'global';
  h.realm = 'cn';
  expect(foreignChatInviteRegion(globalLink)).toBeNull();
  expect(foreignChatInviteRegion(cnLink)).toBe('cn');
});

it('非官方分享域名与非链接文本保持原样放行', () => {
  h.build = 'cn';
  h.realm = 'global';
  expect(foreignChatInviteRegion(`https://share.example.test/chat-invite/${id}`)).toBeNull();
  expect(foreignChatInviteRegion('not a link')).toBeNull();
});

it('分享端点缺失时仍能识别官方公开群地址的跨区', () => {
  h.build = 'cn';
  h.missingShare = true;
  expect(foreignChatInviteRegion('https://share.cindy.app/g/cindy')).toBe('global');
  expect(foreignChatInviteRegion('https://share.cindy.com.cn/g/cindy')).toBeNull();
  expect(foreignChatInviteRegion('cindy://public-group/cindy')).toBeNull();
});

it('口令解析的兜底 base 用安装包区域，不用登录区服', async () => {
  h.build = 'cn';
  h.realm = 'global';
  const fetchMock = vi.fn(async () => ({ status: 200, text: async () => JSON.stringify({ token }) }));
  vi.stubGlobal('fetch', fetchMock);
  await expect(resolveChatInviteShare(id, new AbortController().signal)).resolves.toBe(token);
  expect(fetchMock).toHaveBeenCalledWith(`https://share.cindy.com.cn/api/chat-invites/${id}/token`,
    expect.objectContaining({ method: 'POST' }));
});

it('显式传入的 base 仍然优先（服务端下发的分享域）', async () => {
  h.build = 'cn';
  h.realm = 'global';
  const fetchMock = vi.fn(async () => ({ status: 200, text: async () => JSON.stringify({ token }) }));
  vi.stubGlobal('fetch', fetchMock);
  await resolveChatInviteShare(id, new AbortController().signal, 'https://own-share.example.test');
  expect(fetchMock).toHaveBeenCalledWith(`https://own-share.example.test/api/chat-invites/${id}/token`,
    expect.objectContaining({ method: 'POST' }));
});
