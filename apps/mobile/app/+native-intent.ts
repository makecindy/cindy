import { clearSharedTaskInvitationIntent, receiveSharedTaskInvitationIntent } from '@/device-link/sharedTaskInvitationIntent';
import {
  isProviderShareLinkPath,
  PROVIDER_SHARE_LINK_ROUTE,
  receiveProviderShareLinkIntent,
} from '@/device-link/providerShareLinkIntent';
import { isRelayJoinPath, RELAY_JOIN_ROUTE, receiveRelayJoinIntent } from '@/device-link/relayJoinIntent';
import { WECHAT_APP_ID, WECHAT_UNIVERSAL_LINK } from '@/config/env';
import { isWechatSdkCallback } from '@/auth/wechatCallback';
import { isQrLoginLinkPath, receiveQrLoginIntent } from '@/auth/qrLoginIntent';
import { isChatInviteLinkPath, receiveChatInviteLink } from '@/chat/chatInviteIntent';
import { isGiftCardLinkPath, receiveGiftCardLink } from '@/gift-card/giftCardIntent';
import { isShortcutDeepLinkPath, receiveShortcutDeepLink } from '@/shortcuts/shortcutIntent';
import { isVoiceKeyboardArmDeepLink, receiveVoiceKeyboardArmDeepLink } from '@/voice-keyboard/protocol';
import { parseSharedTaskPeer } from '@cindy/device-link';
import { allDeepLinkSchemes } from '@cindy/maker-shared/brand-identity';
import { cancelColdStartRestore } from '@/session/mobileSessionResume';

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  if (!initial || !/^(?:[a-z][\w+.-]*:\/{2,3})?\/?$/i.test(path)) cancelColdStartRestore();
  try {
    if (isWechatSdkCallback(path, {
      appId: WECHAT_APP_ID,
      universalLink: WECHAT_UNIVERSAL_LINK,
    })) return '/';
    if (/^file:\/\//i.test(path)) return initial ? '/' : null;
    if (receiveQrLoginIntent(path)) return initial ? '/' : null;
    if (receiveChatInviteLink(path)) return initial ? '/' : null;
    if (receiveGiftCardLink(path)) return initial ? '/' : null;
    if (receiveShortcutDeepLink(path)) return initial ? '/' : null;
    if (receiveVoiceKeyboardArmDeepLink(path)) return initial ? '/' : null;
    if (receiveProviderShareLinkIntent(path)) return PROVIDER_SHARE_LINK_ROUTE;
    if (receiveRelayJoinIntent(path)) return RELAY_JOIN_ROUTE;
    const invitationUrl = /^\/(?:shared-session|shared-task\/join)\?/.test(path) ? `cindy:/${path}` : path;
    if (receiveSharedTaskInvitationIntent(invitationUrl)) return '/shared-session';
    const noScheme = path.replace(/^[a-zA-Z][\w+.-]*:\/\//, '/');
    const pathname = noScheme.split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
    const schemeMatch = /^([a-zA-Z][\w+.-]*):\/\//.exec(path);
    const supportedScheme = !schemeMatch || new Set(
      allDeepLinkSchemes(),
    ).has(schemeMatch[1].toLowerCase());
    if (supportedScheme && (pathname === '/session' || pathname.startsWith('/session/'))) {
      const match = /^\/session\/([^/]+)$/.exec(pathname);
      if (!match) return initial ? '/' : null;

      let sessionId: string;
      try {
        sessionId = decodeURIComponent(match[1]);
      } catch {
        return initial ? '/' : null;
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) return initial ? '/' : null;

      const fragmentIndex = noScheme.indexOf('#');
      const pathAndQuery = fragmentIndex < 0 ? noScheme : noScheme.slice(0, fragmentIndex);
      const fragment = fragmentIndex < 0 ? '' : noScheme.slice(fragmentIndex);
      const queryIndex = pathAndQuery.indexOf('?');
      const query = queryIndex < 0 ? '' : pathAndQuery.slice(queryIndex + 1);
      const pairs: Array<[string, string]> = [];
      for (const pair of query.split('&')) {
        if (!pair) continue;
        const equalsIndex = pair.indexOf('=');
        const rawKey = equalsIndex < 0 ? pair : pair.slice(0, equalsIndex);
        const rawValue = equalsIndex < 0 ? '' : pair.slice(equalsIndex + 1);
        try {
          pairs.push([decodeURIComponent(rawKey), decodeURIComponent(rawValue)]);
        } catch {
        }
      }
      const hasDeviceId = pairs.some(([key]) => key === 'deviceId');
      const hasFocusClientId = pairs.some(([key]) => key === 'focusClientId');
      const hasFocusRequestKey = pairs.some(([key]) => key === 'focusRequestKey');
      const linkedDevice = pairs.find(([key]) => key === 'deviceId')?.[1]
        ?? pairs.find(([key]) => key === 'device')?.[1];
      const linkedPeer = linkedDevice ? parseSharedTaskPeer(linkedDevice) : null;
      if (linkedPeer && linkedPeer.role !== 'host') return path;
      const normalizedParams: string[] = [];
      for (const [key, value] of pairs) {
        if (key === 'sessionId') {
          continue;
        } else if (key === 'device') {
          if (!hasDeviceId) normalizedParams.push(`deviceId=${encodeURIComponent(value)}`);
        } else if (key === 'message') {
          if (!hasFocusClientId) {
            normalizedParams.push(`focusClientId=${encodeURIComponent(value)}`);
            if (!initial && !hasFocusRequestKey) normalizedParams.push(`focusRequestKey=${Date.now()}`);
          }
        } else {
          normalizedParams.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
        }
      }

      const normalizedQuery = normalizedParams.join('&');
      return `/sessions/${encodeURIComponent(sessionId)}${normalizedQuery ? `?${normalizedQuery}` : ''}${fragment}`;
    }
    const normalizedForDevice = schemeMatch
      ? `${schemeMatch[1].toLowerCase()}${path.slice(schemeMatch[1].length)}`
      : path;
    const device = /^(?:(?:cindy|cindycn|cindydev):\/\/|\/)devices\/([A-Za-z0-9_-]{1,128})$/.exec(normalizedForDevice);
    if (device) return '/devices/manage/' + device[1];
    if (pathname === '/auth') return initial ? '/' : null;
    if (pathname === '/expo-sharing') return initial ? '/' : null;
    if (pathname === '/shared-session' || pathname === '/shared-task/join') {
      clearSharedTaskInvitationIntent();
      return '/shared-session';
    }
    return path;
  } catch {
    if (isQrLoginLinkPath(path)) return initial ? '/' : null;
    if (isChatInviteLinkPath(path)) return initial ? '/' : null;
    if (isGiftCardLinkPath(path)) return initial ? '/' : null;
    if (isShortcutDeepLinkPath(path)) return initial ? '/' : null;
    if (isVoiceKeyboardArmDeepLink(path)) return initial ? '/' : null;
    if (isProviderShareLinkPath(path)) return PROVIDER_SHARE_LINK_ROUTE;
    return isRelayJoinPath(path) ? RELAY_JOIN_ROUTE : path;
  }
}
