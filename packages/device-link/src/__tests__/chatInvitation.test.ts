import { describe, expect, it } from 'vitest';
import { chatInvitationShareHostRegion, foreignChatInvitationRegion, foreignGroupPublicAddressRegion, parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress } from '../chatInvitation.js';

const token = 'Ab0_-'.repeat(8) + 'xyz';
const id = 'A_0-'.repeat(8);
const page = `https://share.example.test/chat-invite/${id}`;
const cnPage = `https://share.cindy.com.cn/chat-invite/${id}`;
const globalPage = `https://share.cindy.app/chat-invite/${id}`;

describe('chat invitation links', () => {
  it('keeps accepting bare tokens and all three native app schemes', () => {
    expect(parseChatInvitationToken(token)).toBe(token);
    for (const scheme of ['cindy', 'cindycn', 'cindydev']) expect(parseChatInvitationToken(`  ${scheme}://chat-invite/${token}\n`)).toBe(token);
    expect(parseChatInvitationToken(page)).toBeNull();
    expect(parseChatInvitationToken(`https://relay.example.test/chat-invite/join#${token}`)).toBeNull();
  });
  it('reads one opaque share ID from a complete link or shared text without trusting its host', () => {
    for (const input of [page, `邀请你加入群聊：${page}`, `Join us: ${page}.`, `「${page}」`, `[群聊](${page})`,
      page.replace('share.example.test', 'untrusted.example.test'),
      page.replace('https://share.example.test', 'http://localhost:3000'),
      page.replace('https://share.example.test', 'http://127.0.0.1:3000'),
      page.replace('https://share.example.test', 'http://[::1]:3000'),
    ]) expect(parseChatInvitationShareId(input)).toBe(id);
    expect(parseChatInvitationShareId(id)).toBeNull();
  });
  it.each([
    `${page}?token=${token}`, `${page}#${token}`, `${page}/`, page.slice(0,-1), `${page}a`,
    page.replace('https:', 'http:'), page.replace('https:', 'ftp:'), page.replace('https:', 'HTTPS:'),
    page.replace('share.example.test', 'user:pass@share.example.test'), `${page} ${page}`, `${page} https://another.test/chat-invite/${id}`,
    `https://share.example.test/chat-invite/join#${token}`, `https://share.example.test/s/${id}`,
    `https://share.example.test/prefix/chat-invite/${id}`, `javascript:alert(1)//chat-invite/${id}`,
    `cindy://chat-invite/${token.slice(1)}`, `xdt-maker://chat-invite/${token}`, '', '   ',
  ])('rejects malformed or ambiguous references: %s', input => {
    expect(parseChatInvitationShareId(input)).toBeNull();
    expect(parseChatInvitationToken(input)).toBeNull();
  });
  it('rejects non-string and oversized input', () => {
    for (const input of [undefined as unknown as string, `${page} ${'x'.repeat(8192)}`]) {
      expect(parseChatInvitationShareId(input)).toBeNull(); expect(parseChatInvitationToken(input)).toBeNull();
    }
  });
  it('detects only the other official region host and keeps every other link unchanged', () => {
    expect(foreignChatInvitationRegion(globalPage, 'https://share.cindy.com.cn', 'cn')).toBe('global');
    expect(foreignChatInvitationRegion(cnPage, 'https://share.cindy.app', 'global')).toBe('cn');
    expect(foreignChatInvitationRegion(`Join: ${globalPage}`, 'https://share.cindy.com.cn', 'cn')).toBe('global');
    expect(foreignChatInvitationRegion(globalPage.replace('share.cindy.app', 'share.cindy.app.'), 'https://share.cindy.com.cn', 'cn')).toBe('global');
    expect(foreignChatInvitationRegion(cnPage, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignChatInvitationRegion(globalPage, 'https://share.cindy.app', 'global')).toBeNull();
    expect(foreignChatInvitationRegion(cnPage, 'https://custom.example.test', 'cn')).toBeNull();
    expect(foreignChatInvitationRegion(globalPage, 'https://custom.example.test', 'global')).toBeNull();
    expect(foreignChatInvitationRegion(page, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignChatInvitationRegion(`cindy://chat-invite/${token}`, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignChatInvitationRegion(token, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignChatInvitationRegion(`https://constructor/chat-invite/${id}`, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignChatInvitationRegion(`https://__proto__/chat-invite/${id}`, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(chatInvitationShareHostRegion(cnPage)).toBe('cn');
    expect(chatInvitationShareHostRegion(globalPage)).toBe('global');
    expect(chatInvitationShareHostRegion(page)).toBeNull();
    expect(chatInvitationShareHostRegion(`cindy://chat-invite/${token}`)).toBeNull();
    expect(chatInvitationShareHostRegion(`https://constructor/chat-invite/${id}`)).toBeNull();
    expect(foreignChatInvitationRegion('not a link', 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignChatInvitationRegion(globalPage, 'not a url', 'cn')).toBeNull();
  });
});

describe('group public address links', () => {
  const address = 'cindy-feedback';
  const link = `https://share.example.test/g/${address}`;
  it('reads the address from a complete link, shared text or a native link, without trusting the host', () => {
    for (const input of [link, `加入群聊：${link}`, `Join: ${link}.`, `「${link}」`, link.replace('share.example.test', 'share.example.cn'),
      link.replace('https://share.example.test', 'http://127.0.0.1:3350'),
      ...['cindy', 'cindycn', 'cindydev'].map(scheme => ` ${scheme}://public-group/${address}\n`)]) expect(parseGroupPublicAddress(input)).toBe(address);
    expect(parseChatInvitationShareId(link)).toBeNull();
    expect(parseGroupPublicAddress(page)).toBeNull();
  });
  it.each([
    `${link}?x=1`, `${link}#x`, `${link}/`, link.replace('https:', 'http:'), link.replace(address, 'Cindy'), link.replace(address, 'ab'),
    link.replace(address, '-cindy'), link.replace(address, 'x'.repeat(25)), `https://share.example.test/prefix/g/${address}`,
    `${link} https://another.test/g/other`, `cindy://public-group/UPPER`, `cindy://public-group/${address}/x`, `xdt-maker://public-group/${address}`, address, '',
  ])('rejects malformed or ambiguous addresses: %s', input => {
    expect(parseGroupPublicAddress(input)).toBeNull();
  });
  it('flags only the other official region host and leaves native links opaque', () => {
    expect(foreignGroupPublicAddressRegion(`https://share.cindy.app/g/${address}`, 'https://share.cindy.com.cn', 'cn')).toBe('global');
    expect(foreignGroupPublicAddressRegion(`https://share.cindy.com.cn/g/${address}`, 'https://share.cindy.app', 'global')).toBe('cn');
    expect(foreignGroupPublicAddressRegion(`https://share.cindy.com.cn/g/${address}`, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignGroupPublicAddressRegion(link, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignGroupPublicAddressRegion(`cindy://public-group/${address}`, 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignGroupPublicAddressRegion(link, 'not a url', 'cn')).toBeNull();
    expect(foreignGroupPublicAddressRegion('https://constructor/g/cindy', 'https://share.cindy.com.cn', 'cn')).toBeNull();
    expect(foreignGroupPublicAddressRegion('https://__proto__/g/cindy', 'https://share.cindy.com.cn', 'cn')).toBeNull();

  });
});
