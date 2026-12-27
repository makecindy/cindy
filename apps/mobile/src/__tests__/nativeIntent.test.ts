import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/env', () => ({
  WECHAT_APP_ID: 'wx-test-mobile',
  WECHAT_UNIVERSAL_LINK: 'https://login.example.com/app/',
}));

import { setMobileAuthOwner, invalidateMobileAuthOwnerForSwitch } from '@/auth/authOwnerGeneration';
import {
  clearQrAddAccountSession,
  clearQrLoginIntent,
  getPendingQrLoginIntent,
  takePendingQrLoginIntent,
} from '@/auth/qrLoginIntent';
import { encodeQrLoginUrl } from '@cindy/auth-client';
import { clearSharedTaskInvitationIntent, getPendingSharedTaskInvitationIntent } from '@/device-link/sharedTaskInvitationIntent';
import {
  clearProviderShareLinkIntent,
  peekProviderShareLinkIntentForTest,
  takeProviderShareLinkIntent,
} from '@/device-link/providerShareLinkIntent';
import { clearRelayJoinIntent, getPendingRelayJoinIntent } from '@/device-link/relayJoinIntent';
import { redirectSystemPath } from '../../app/+native-intent';
import { PROVIDER_SHARE_LINK_TTL_MS, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { buildMobileSessionDeepLink } from '@/session/sessionLinks';
import { closeChatInvite, getChatInviteIntent, openManualChatInvite, setManualChatInviteLink } from '@/chat/chatInviteIntent';
import { closeGiftCard, getGiftCardIntent } from '@/gift-card/giftCardIntent';
import {
  consumePendingShortcutAction,
  resetShortcutIntentStateForTests,
} from '@/shortcuts/shortcutIntent';

const invitation = 'A'.repeat(43);
const incoming = 'cindy://shared-session?invitation=' + invitation + '&server=https%3A%2F%2Frelay.example.test';
const shareInvitation = 'B'.repeat(43);
const shareIncoming = 'cindy://provider-share/join?invitation=' + shareInvitation + '&server=https%3A%2F%2Frelay.example.test%2Fdl';
const shareWebLink = 'https://relay.example.test/dl/provider-share/join#' + shareInvitation;
const relayCode = 'R'.repeat(43);
const relayOwnerKey = 'Q'.repeat(43);
const relayPairSecret = 'S'.repeat(43);
const relayUnsignedIncoming = 'cindy://relay/join?u=' + encodeURIComponent('https://relay.home.example:47820/') + '&c=' + relayCode;
const relayIncoming = relayUnsignedIncoming + '&o=' + relayOwnerKey + '&s=' + relayPairSecret;
function clearChatInvite() {
  const pending = getChatInviteIntent();
  if (pending) closeChatInvite(pending.id);
}
function clearGiftCard() {
  const pending = getGiftCardIntent();
  if (pending) closeGiftCard(pending.id);
}
beforeEach(() => { vi.useFakeTimers(); clearSharedTaskInvitationIntent(); clearProviderShareLinkIntent(); clearRelayJoinIntent(); clearQrLoginIntent(); clearQrAddAccountSession(); clearChatInvite(); clearGiftCard(); resetShortcutIntentStateForTests(); setMobileAuthOwner(null); });
afterEach(() => { clearSharedTaskInvitationIntent(); clearProviderShareLinkIntent(); clearRelayJoinIntent(); clearQrLoginIntent(); clearQrAddAccountSession(); clearChatInvite(); clearGiftCard(); resetShortcutIntentStateForTests(); vi.useRealTimers(); });

describe('mobile native deep-link redirects', () => {
  it.each([true, false])('intercepts shortcut control deep links without 404 (initial=%s)', (initial) => {
    for (const scheme of ['cindy', 'cindycn', 'cindydev']) {
      const path = `${scheme}://shortcut/voice-new-task?deviceId=mac-1&nonce=n-${scheme}-${initial}`;
      expect(redirectSystemPath({ path, initial })).toBe(initial ? '/' : null);
      expect(consumePendingShortcutAction()).toMatchObject({
        kind: 'voice_new_task',
        deviceId: 'mac-1',
      });
      expect(redirectSystemPath({ path, initial: false })).toBeNull();
      expect(consumePendingShortcutAction()).toBeNull();
    }
    expect(redirectSystemPath({ path: 'cindy://shortcut/unknown', initial })).toBe(initial ? '/' : null);
    expect(consumePendingShortcutAction()).toBeNull();
  });

  it.each(['cindy', 'cindycn', 'CindyCN', 'cindydev'])('opens a ready device in the %s app', scheme => {
    for (const initial of [true, false]) {
      expect(redirectSystemPath({ path: scheme + '://devices/guest-42', initial })).toBe('/devices/manage/guest-42');
    }
  });

  it.each([true, false])('receives gift card links without routing their redeem code (initial=%s)', initial => {
    for (const path of ['cindy://gift/G0123456789ABCDE', 'cindycn://gift/G012-3456-789A-BCDE', '/gift/G0123456789ABCDE']) {
      const route = redirectSystemPath({ path, initial });
      expect(route).toBe(initial ? '/' : null);
      expect(getGiftCardIntent()).toMatchObject({ code: 'G0123456789ABCDE' });
      expect(getChatInviteIntent()).toBeNull();
      clearGiftCard();
    }
    expect(redirectSystemPath({ path: 'cindy://gift/oops', initial })).toBe(initial ? '/' : null);
    expect(getGiftCardIntent()).toMatchObject({ invalidLink: true });
  });

  it.each([true, false])('receives group invitations without routing their token (initial=%s)', initial => {
    for (const path of [
      `cindy://chat-invite/${invitation}`,
      `cindycn://chat-invite/${invitation}`,
      `cindydev://chat-invite/${invitation}`,
      `/chat-invite/${invitation}`,
    ]) {
      const route = redirectSystemPath({ path, initial });
      expect(route).toBe(initial ? '/' : null);
      expect(getChatInviteIntent()).toMatchObject({ link: `cindy://chat-invite/${invitation}`, hasOtherInvitation: false });
      expect(getPendingSharedTaskInvitationIntent()).toBeNull();
      clearChatInvite();
    }
  });

  it('opens a group public address from either link form as one canonical invitation', () => {
    for (const path of ['cindy://public-group/cindy', 'cindycn://public-group/cindy', '/public-group/cindy', 'https://share.example.test/g/cindy']) {
      expect(redirectSystemPath({ path, initial: true })).toBe('/');
      expect(getChatInviteIntent()).toMatchObject({ link: 'cindy://public-group/cindy', hasOtherInvitation: false });
      clearChatInvite();
    }
    expect(redirectSystemPath({ path: 'cindy://public-group/Bad_Name', initial: false })).toBeNull();
    expect(getChatInviteIntent()).toMatchObject({ link: 'cindy://chat-invite/' });
    clearChatInvite();
  });

  it('keeps opaque share references outside router state and deduplicates the same share', () => {
    const link = `https://share.example.test/chat-invite/${'s'.repeat(32)}`;
    expect(redirectSystemPath({ path: link, initial: true })).toBe('/');
    const target = getChatInviteIntent()!;
    expect(target.link).toBe(link);
    for (const path of [link, link.replace('share.example.test', 'share-cn.example.test')]) {
      expect(redirectSystemPath({ path, initial: false })).toBeNull();
      expect(getChatInviteIntent()).toBe(target);
    }
  });

  it('keeps a resolved manual share as the same invitation when its original link opens again', () => {
    const link = `https://share.example.test/chat-invite/${'s'.repeat(32)}`;
    openManualChatInvite(); const id = getChatInviteIntent()!.id;
    setManualChatInviteLink(id, link);
    setManualChatInviteLink(id, `cindy://chat-invite/${invitation}`);
    for (const path of [link, link.replace('share.example.test', 'share-cn.example.test')]) {
      redirectSystemPath({ path, initial: false });
      expect(getChatInviteIntent()?.hasOtherInvitation).toBe(false);
    }
    setManualChatInviteLink(id);
    const other = `https://share.example.test/chat-invite/${'t'.repeat(32)}`;
    setManualChatInviteLink(id, other); setManualChatInviteLink(id, `cindy://chat-invite/${shareInvitation}`);
    redirectSystemPath({ path: link, initial: false });
    expect(getChatInviteIntent()?.hasOtherInvitation).toBe(true);
  });

  it('shows the local format result without retaining malformed input or selecting its server', () => {
    for (const path of [
      'cindy://chat-invite/short',
      `cindycn://chat-invite/${invitation}?secret=fixture`,
      `cindydev://chat-invite/${invitation}#fixture`,
      `other://chat-invite/${invitation}`,
      `cindy://CHAT-INVITE/${invitation}`,
      `/chat-invite/join#${invitation}?app=other`,
      `https://user@public.example.invalid/chat-invite/join#${invitation}`,
      `http://public.example.invalid/chat-invite/join#${invitation}`,
      `/chat-invite/join?token=${invitation}`,
    ]) {
      expect(redirectSystemPath({ path, initial: false })).toBeNull();
      expect(getChatInviteIntent()).toMatchObject({ link: 'cindy://chat-invite/' });
      clearChatInvite();
    }
  });

  it('retains the original group target through unsuccessful login and account changes until closed', () => {
    redirectSystemPath({ path: `cindy://chat-invite/${invitation}`, initial: true });
    const target = getChatInviteIntent()!;
    redirectSystemPath({ path: 'cindy://auth?error=access_denied', initial: false });
    expect(getChatInviteIntent()).toBe(target);
    setMobileAuthOwner('first');
    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('second', 'cn');
    expect(getChatInviteIntent()).toBe(target);
    closeChatInvite(target.id);
    expect(getChatInviteIntent()).toBeNull();
  });

  it('deduplicates a group link and leaves a different invitation to be reopened', () => {
    redirectSystemPath({ path: `cindy://chat-invite/${invitation}`, initial: false });
    const target = getChatInviteIntent()!;
    redirectSystemPath({ path: `cindycn://chat-invite/${invitation}`, initial: false });
    expect(getChatInviteIntent()).toBe(target);
    redirectSystemPath({ path: `cindy://chat-invite/${shareInvitation}`, initial: false });
    expect(getChatInviteIntent()).toEqual({ ...target, hasOtherInvitation: true });
    closeChatInvite(target.id);
    expect(getChatInviteIntent()).toBeNull();
  });

  it('shares manual entry with the external host and ignores a stale close callback', () => {
    openManualChatInvite();
    const manual = getChatInviteIntent()!;
    openManualChatInvite();
    expect(getChatInviteIntent()).toBe(manual);
    redirectSystemPath({ path: `cindy://chat-invite/${invitation}`, initial: false });
    expect(getChatInviteIntent()).toEqual({ ...manual, hasOtherInvitation: true });
    closeChatInvite(manual.id);
    redirectSystemPath({ path: `cindy://chat-invite/${invitation}`, initial: false });
    closeChatInvite(manual.id);
    expect(getChatInviteIntent()?.link).toBe(`cindy://chat-invite/${invitation}`);
  });

  it('keeps the invitation out of router state, survives the first login, and clears on an account change', () => {
    expect(redirectSystemPath({ path: incoming, initial: true })).toBe('/shared-session');
    expect(getPendingSharedTaskInvitationIntent()).toMatchObject({ invitation, server: 'https://relay.example.test' });
    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('first');
    expect(getPendingSharedTaskInvitationIntent()).not.toBeNull();
    invalidateMobileAuthOwnerForSwitch();
    expect(getPendingSharedTaskInvitationIntent()).toBeNull();
  });

  it('keeps the invitation when the first login fails, without extending its expiry', () => {
    redirectSystemPath({ path: incoming, initial: true });
    vi.advanceTimersByTime(10 * 60_000);
    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner(null);
    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('first');
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(getPendingSharedTaskInvitationIntent()).toMatchObject({ invitation });
    vi.advanceTimersByTime(1);
    expect(getPendingSharedTaskInvitationIntent()).toBeNull();
  });

  it.each([
    ['switches to another account', () => undefined, 'second'],
    ['signs out before another account signs in', () => setMobileAuthOwner(null), 'second'],
    ['fails to switch and returns to the same account', () => undefined, 'first'],
  ])('drops an invitation received while signed in when the user %s', (_label, leave, next) => {
    setMobileAuthOwner('first');
    redirectSystemPath({ path: incoming, initial: false });
    expect(getPendingSharedTaskInvitationIntent()).toMatchObject({ invitation });
    leave();
    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner(next);
    expect(getPendingSharedTaskInvitationIntent()).toBeNull();
  });

  describe('session task links', () => {
    it.each([true, false])('routes canonical and legacy links with their device and message target (initial=%s)', initial => {
      for (const path of [
        'cindy://session/s-123?device=host-7&message=msg-9&source=history#inbox',
        'cindycn://session/s-123?device=host-7&message=msg-9&source=history#inbox',
        'CindyCN://session/s-123?device=host-7&message=msg-9&source=history#inbox',
        'cindydev://session/s-123?device=host-7&message=msg-9&source=history#inbox',
        'xdt-maker://session/s-123?device=host-7&message=msg-9&source=history#inbox',
        '/session/s-123?device=host-7&message=msg-9&source=history#inbox',
      ]) {
        expect(redirectSystemPath({ path, initial })).toBe(
          `/sessions/s-123?deviceId=host-7&focusClientId=msg-9${initial ? '' : `&focusRequestKey=${Date.now()}`}&source=history#inbox`,
        );
      }
    });

    it('preserves canonical query names over legacy aliases', () => {
      expect(redirectSystemPath({
        path: 'cindy://session/s-123?device=legacy&deviceId=canonical&message=old&focusClientId=current',
        initial: false,
      })).toBe('/sessions/s-123?deviceId=canonical&focusClientId=current');
    });

    it('keeps the validated path session when a query repeats the route key', () => {
      expect(redirectSystemPath({
        path: 'cindy://session/s-123?sessionId=other&source=history',
        initial: false,
      })).toBe('/sessions/s-123?source=history');
    });

    it.each([true, false])('keeps invalid singular session links out of an unmatched route (initial=%s)', initial => {
      for (const path of ['/session/', '/session/%E0%A4%A', '/session/%2F', '/session/a/b', '/session/.hidden', '/session/a%20b', '/session/' + 'a'.repeat(129)]) {
        expect(redirectSystemPath({ path, initial })).toBe(initial ? '/' : null);
      }
    });

    it('does not treat an unrelated scheme as a Cindy session link', () => {
      const path = 'evil://session/s-123?device=host-7&message=msg-9';
      expect(redirectSystemPath({ path, initial: false })).toBe(path);
    });

    it('drops malformed query pairs without forwarding replacement characters', () => {
      expect(redirectSystemPath({
        path: 'cindy://session/s-123?device=%E0%A4%A&message=msg-9',
        initial: false,
      })).toBe(`/sessions/s-123?focusClientId=msg-9&focusRequestKey=${Date.now()}`);
    });

    it('keeps guest shared-task links on the original route contract', () => {
      const peer = sharedTaskGuestPeer('task', 'member', 'host-7');
      const path = `cindy://session/task?device=${encodeURIComponent(peer)}`;
      expect(redirectSystemPath({ path, initial: false })).toBe(path);
    });
  });

  it('opens an already joined task from the copied link without creating an invitation', () => {
    const peer = sharedTaskHostPeer('share', 'host');
    const link = buildMobileSessionDeepLink('task', { deviceId: peer });
    const expected = '/sessions/task?deviceId=' + encodeURIComponent(peer);
    expect(redirectSystemPath({ path: link, initial: true })).toBe(expected);
    expect(redirectSystemPath({ path: link.replace('cindy:/', ''), initial: false })).toBe(expected);
    expect(getPendingSharedTaskInvitationIntent()).toBeNull();
  });

  it('handles a warm path and expires an unclaimed invitation', () => {
    redirectSystemPath({ path: incoming.replace('cindy:/', ''), initial: false });
    expect(getPendingSharedTaskInvitationIntent()).not.toBeNull();
    vi.advanceTimersByTime(15 * 60_000);
    expect(getPendingSharedTaskInvitationIntent()).toBeNull();
  });
  it.each([true, false])('normalizes both relative invitation routes without retaining secrets (initial=%s)', initial => {
    for (const route of ['/shared-session', '/shared-task/join']) {
      const path = route + incoming.slice(incoming.indexOf('?'));
      expect(redirectSystemPath({ path, initial })).toBe('/shared-session');
      expect(getPendingSharedTaskInvitationIntent()).toMatchObject({ invitation, server: 'https://relay.example.test' });
      expect(redirectSystemPath({ path: path + '&invitation=bad', initial })).toBe('/shared-session');
      expect(getPendingSharedTaskInvitationIntent()).toBeNull();
    }
  });
  it('drops an earlier pending invitation when a malformed one arrives', () => {
    redirectSystemPath({ path: incoming, initial: false });
    expect(redirectSystemPath({ path: incoming + '&invitation=bad', initial: false })).toBe('/shared-session');
    expect(getPendingSharedTaskInvitationIntent()).toBeNull();
  });

  it.each([true, false])('opens the provider share screen without exposing the token in the route (initial=%s)', initial => {
    for (const [path, link] of [
      [shareIncoming, shareWebLink],
      [shareWebLink, shareWebLink],
      [shareIncoming.replace('cindy://', 'cindycn://'), shareWebLink + '?app=cindycn'],
      [shareIncoming.replace('cindy://', 'cindydev://'), shareWebLink + '?app=cindydev'],
      [shareIncoming.replace('cindy://', 'xdt-maker://'), shareWebLink],
      [shareIncoming.replace('cindy:/', ''), shareWebLink],
    ]) {
      const route = redirectSystemPath({ path, initial });
      expect(route).toBe('/provider-share');
      expect(takeProviderShareLinkIntent()).toEqual({ link });
      expect(peekProviderShareLinkIntentForTest()).toBeNull();
      expect(getPendingSharedTaskInvitationIntent()).toBeNull();
    }
  });

  it('keeps nothing for malformed provider-share links and never forwards their query', () => {
    redirectSystemPath({ path: shareIncoming, initial: false });
    for (const path of [
      shareIncoming + '&invitation=bad',
      shareIncoming + '#fragment',
      'cindy://provider-share/join?invitation=short&server=https%3A%2F%2Frelay.example.test',
      'cindy://provider-share/join?invitation=' + shareInvitation + '&server=http%3A%2F%2Frelay.example.test',
      'cindy://provider-share?invitation=' + shareInvitation,
      '/provider-share/other?invitation=' + shareInvitation,
    ]) {
      expect(redirectSystemPath({ path, initial: false })).toBe('/provider-share');
      expect(peekProviderShareLinkIntentForTest()).toEqual({ link: null });
    }
    expect(redirectSystemPath({ path: '/provider-shared?x=1', initial: false })).toBe('/provider-shared?x=1');
  });

  it('forgets an unopened provider-share link after its lifetime or an account change', () => {
    redirectSystemPath({ path: shareIncoming, initial: true });
    vi.advanceTimersByTime(PROVIDER_SHARE_LINK_TTL_MS - 1);
    expect(peekProviderShareLinkIntentForTest()).toEqual({ link: shareWebLink });
    vi.advanceTimersByTime(1);
    expect(peekProviderShareLinkIntentForTest()).toBeNull();

    setMobileAuthOwner('first');
    redirectSystemPath({ path: shareIncoming, initial: false });
    expect(peekProviderShareLinkIntentForTest()).toEqual({ link: shareWebLink });
    invalidateMobileAuthOwnerForSwitch();
    expect(peekProviderShareLinkIntentForTest()).toBeNull();
  });

  it.each([true, false])('routes relay join links to the join page without the join code (initial=%s)', initial => {
    for (const path of [
      relayIncoming,
      relayIncoming.replace('cindy://', 'cindycn://'),
      relayIncoming.replace('cindy://', 'cindydev://'),
      relayIncoming.replace('cindy:/', ''),
      relayIncoming.replace('cindy://', ''),
    ]) {
      const route = redirectSystemPath({ path, initial });
      expect(route).toBe('/relay-join');
      expect(getPendingRelayJoinIntent()?.link).toEqual({
        baseUrl: 'https://relay.home.example:47820',
        code: relayCode,
        ownerPublicKey: relayOwnerKey,
        pairSecret: relayPairSecret,
      });
      expect(getPendingSharedTaskInvitationIntent()).toBeNull();
    }
  });

  it('keeps nothing for malformed relay join links and forgets a valid one after expiry or an account switch', () => {
    for (const path of [
      relayIncoming.replace('c=' + relayCode, 'c=short'),
      relayUnsignedIncoming,
      'cindy://relay/join?u=' + encodeURIComponent('ftp://relay.home.example') + '&c=' + relayCode,
      'xdt-maker://relay/join?u=https%3A%2F%2Frelay.home.example&c=' + relayCode,
      '/relay?c=' + relayCode,
    ]) {
      expect(redirectSystemPath({ path, initial: false })).toBe('/relay-join');
      expect(getPendingRelayJoinIntent()?.link).toBeNull();
    }
    redirectSystemPath({ path: relayIncoming, initial: true });
    vi.advanceTimersByTime(10 * 60_000);
    expect(getPendingRelayJoinIntent()).toBeNull();

    redirectSystemPath({ path: relayIncoming, initial: false });
    setMobileAuthOwner('first');
    expect(getPendingRelayJoinIntent()?.link).not.toBeNull();
    invalidateMobileAuthOwnerForSwitch();
    expect(getPendingRelayJoinIntent()).toBeNull();
  });

  it('preserves an anonymous relay join through fresh-login cleanup and clears it on a later account switch', () => {
    expect(redirectSystemPath({ path: relayIncoming, initial: true })).toBe('/relay-join');
    const original = getPendingRelayJoinIntent();
    invalidateMobileAuthOwnerForSwitch();
    expect(getPendingRelayJoinIntent()).toBe(original);
    setMobileAuthOwner('first');
    expect(getPendingRelayJoinIntent()).toBe(original);
    invalidateMobileAuthOwnerForSwitch();
    expect(getPendingRelayJoinIntent()).toBeNull();
  });

  it.each([true, false])('keeps WeChat SDK callbacks out of navigation (initial=%s)', (initial) => {
    for (const path of [
      'cindycn://oauth?code=test-wechat-code&state=test-state',
      'wx-test-mobile://oauth?code=test-wechat-code&state=test-state',
      '/oauth/?code=test-wechat-code#fragment',
      'wx-test-mobile://refreshToken?wechat_auth_context_id=test-context',
      'https://login.example.com/app/wx-test-mobile/oauth?code=test-wechat-code',
      'https://login.example.com/app/wx-test-mobile/refreshToken/',
      'https://login.example.com/app/oauth?code=test-wechat-code',
      'cindycn://app/wx-test-mobile/oauth?code=test-wechat-code',
      '/app/wx-test-mobile/refreshToken/',
      'https://login.example.com/app/wx-test-mobile/?_wechat_sdk_biz_data=test-payload&_wechat_sdk_biz_data_len=12',
      'cindycn://app/wx-test-mobile/?_wechat_sdk_biz_data=test-payload&_wechat_sdk_biz_data_len=12',
      '/app/wx-test-mobile/?_wechat_sdk_biz_data=test-payload',
    ]) {
      expect(redirectSystemPath({ path, initial })).toBe('/');
    }
  });

  it('does not consume unrelated paths, hosts or app IDs', () => {
    for (const path of [
      'cindycn://oauth/another-route',
      'https://other.example.com/app/oauth?code=test-code',
      'https://login.example.com/elsewhere/oauth',
      'https://login.example.com/app/wx-other/oauth',
      'https://login.example.com/app/article',
      'https://user@login.example.com/app/oauth',
      'https://other.example.com/app/wx-test-mobile/?_wechat_sdk_biz_data=test-payload',
      'cindycn://app/wx-other/?_wechat_sdk_biz_data=test-payload',
      'cindycn://elsewhere/wx-test-mobile/?_wechat_sdk_biz_data=test-payload',
      'cindycn://app/wx-test-mobile/article?_wechat_sdk_biz_data=test-payload',
      'cindycn://app/wx-test-mobile/',
      'cindycn://app/wx-test-mobile/?other=test-payload#_wechat_sdk_biz_data=test-payload',
      'cindycn://app/wx-test-mobile/?_wechat_sdk_biz_data_extra=test-payload',
    ]) {
      expect(redirectSystemPath({ path, initial: false })).toBe(path);
    }
  });

  it('lets the pending-batch bridge own cold and warm share navigation', () => {
    expect(redirectSystemPath({
      path: 'cindycn://expo-sharing',
      initial: true,
    })).toBe('/');
    expect(redirectSystemPath({
      path: '/expo-sharing?source=share-extension',
      initial: false,
    })).toBeNull();
  });

  it('intercepts incoming file:// URLs without routing to an unmatched screen', () => {
    expect(redirectSystemPath({
      path: 'file:///var/mobile/Containers/Data/Application/uuid/Documents/Inbox/report.pdf',
      initial: true,
    })).toBe('/');
    expect(redirectSystemPath({
      path: 'FILE:///var/mobile/Containers/Data/Application/uuid/Documents/Inbox/notes.md',
      initial: false,
    })).toBeNull();
  });

  it.each(['cindy://auth?code=fixture&state=fixture', 'cindycn://auth?error=access_denied&state=fixture', '/auth?code=fixture'])('keeps the current route for warm OAuth callbacks: %s', path => {
    expect(redirectSystemPath({path, initial: false})).toBeNull();
    expect(redirectSystemPath({path, initial: true})).toBe('/');
  });

  it('preserves existing auth and ordinary deep-link behavior', () => {
    expect(redirectSystemPath({
      path: 'cindy://auth?code=abc',
      initial: true,
    })).toBe('/');
    expect(redirectSystemPath({
      path: '/sessions/session-1',
      initial: false,
    })).toBe('/sessions/session-1');
  });

  it.each([true, false])('captures QR login Universal Links and scheme fallbacks without leaking tokens to routes (initial=%s)', (initial) => {
    clearQrLoginIntent();
    const payload = {
      kind: 'handoff' as const,
      region: 'cn' as const,
      id: 'H'.repeat(22),
      scanToken: 'T'.repeat(32),
      deviceName: 'Dash Mac',
      platform: 'darwin',
    };
    const universalCn = encodeQrLoginUrl('https://cindy.cn/app/login', payload);
    const encoded = new URL(universalCn).searchParams.get('cindy_login')!;
    const cases = [
      universalCn,
      encodeQrLoginUrl('https://cindy.app/app/login', { ...payload, region: 'global' }),
      encodeQrLoginUrl('https://login.example.com/app/login', payload),
      encodeQrLoginUrl('https://cindy.cn/download/', payload),
      `cindycn://qr-login?cindy_login=${encoded}`,
      `cindy://qr-login?cindy_login=${encoded}`,
      `cindydev://qr-login?cindy_login=${encoded}`,
      `cindy:///qr-login?cindy_login=${encoded}`,
      `cindycn:///app/login?cindy_login=${encoded}`,
      `/app/login?cindy_login=${encoded}`,
      `/qr-login?cindy_login=${encoded}`,
    ];
    for (const incomingPath of cases) {
      expect(redirectSystemPath({ path: incomingPath, initial })).toBe(initial ? '/' : null);
      const taken = takePendingQrLoginIntent();
      expect(taken?.payload?.id).toBe(payload.id);
      expect(taken?.payload?.scanToken).toBe(payload.scanToken);
      expect(getPendingQrLoginIntent()).toBeNull();
    }

    for (const malformed of [
      'https://cindy.cn/app/login?cindy_login=broken',
      'https://cindy.app/app/login',
      'cindy://qr-login?cindy_login=not-valid',
      'cindy:///qr-login?cindy_login=not-valid',
      '/qr-login',
    ]) {
      expect(redirectSystemPath({ path: malformed, initial })).toBe(initial ? '/' : null);
      expect(takePendingQrLoginIntent()?.payload).toBeNull();
    }

    expect(redirectSystemPath({ path: universalCn, initial })).toBe(initial ? '/' : null);
    expect(getPendingQrLoginIntent()?.payload?.id).toBe(payload.id);
    vi.advanceTimersByTime(2 * 60_000);
    expect(getPendingQrLoginIntent()).toBeNull();

    expect(redirectSystemPath({ path: 'https://cindy.cn/download/', initial: false })).toBe('https://cindy.cn/download/');
    expect(getPendingQrLoginIntent()).toBeNull();
  });
});
