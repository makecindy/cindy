// expo-router 深链拦截。
//
// auth-server 回调 cindycn://auth / cindy://auth 与 Share Extension 的
// cindycn://expo-sharing / cindy://expo-sharing 都没有对应路由页,默认会落到
// expo-router 的 +not-found(「Unmatched Route」白屏)。这里在冷启动时把认证回跳重定向到首页，热回跳保留当前页面；分享跳到
// 目标选择页由根级 IncomingShareBridge 在确认待领取 payload 后统一打开。
//
// 实际的 PKCE code 交换**不依赖路由**:由 src/auth/AuthContext.tsx 的 Linking.addEventListener /
// getInitialURL 监听器独立捕获原始 URL 并完成(见其 handleDeepLink)。本文件只负责别让路由 404。
//
// 系统浏览器认证与微信原生授权的回跳都可能同时送到 Router；微信 SDK 的
// oauth / refreshToken 及 Universal Link 校验回跳由原生 delegate 消费，也不对应页面。本文件仅控制导航，
// 不交换或解析授权票据，不更改原生 SDK 的 state 校验。
//
// 纯 JS(不进 @expo/fingerprint / 不改 runtimeVersion),可随热更下发。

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
import { isDesktopEntryLink, receiveDesktopEntryLink } from '@/device-link/desktopEntryIntent';
import { isGiftCardLinkPath, receiveGiftCardLink } from '@/gift-card/giftCardIntent';
import { isShortcutDeepLinkPath, receiveShortcutDeepLink } from '@/shortcuts/shortcutIntent';
import { parseSharedTaskPeer } from '@cindy/device-link';
import { allDeepLinkSchemes } from '@cindy/maker-shared/brand-identity';
import { cancelColdStartRestore } from '@/session/mobileSessionResume';

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  if (!initial || !/^(?:[a-z][\w+.-]*:\/{2,3})?\/?$/i.test(path)) cancelColdStartRestore();
  try {
    // OpenSDK 的授权及 Universal Link 校验回调也会被 Expo Linking 广播给 Router。
    // 它们由原生 delegate 消费，不能当页面显示（更不能在 404 中展示 code）。
    // 不把微信 code 交给 auth-server 的 /auth PKCE 交换：两者不是同一种票据。
    if (isWechatSdkCallback(path, {
      appId: WECHAT_APP_ID,
      universalLink: WECHAT_UNIVERSAL_LINK,
    })) return '/';
    // 手机相机（Universal Links / App Links）或官网落地页拉起的扫码登录：
    // 一次性扫码凭据只留在内存，不进路由状态；冷启动回首页由 NavigationGate 接手，
    // 热唤起保留当前页面，不闪 404。
    if (receiveQrLoginIntent(path)) return initial ? '/' : null;
    // 桌面入口组件：目标只留在内存里，冷启动先回首页、热唤起保留当前页；
    // 登录就绪后由根级 DesktopEntryHost 校验白名单再跳转。
    if (isDesktopEntryLink(path)) { receiveDesktopEntryLink(path); return initial ? '/' : null; }
    // Group invitations stay in memory across login. A warm link preserves the
    // current page; the single root Host presents the invitation after auth.
    if (receiveChatInviteLink(path)) return initial ? '/' : null;
    // 礼品卡兑换码等同于余额：只留在内存，不进路由状态。冷启动回首页，热唤起保留当前页面，
    // 登录后由根级 GiftCardHost 呈现兑换面板；残缺的链接同样在面板里提示无效。
    if (receiveGiftCardLink(path)) return initial ? '/' : null;
    // iOS Shortcuts & Action Button Controls (`<scheme>://shortcut/...`): hold the parsed action
    // in memory and let ShortcutsForegroundBridge navigate once auth & navigation are ready.
    if (receiveShortcutDeepLink(path)) return initial ? '/' : null;
    // 供应商分享链接只能在电脑上申请:手机只显示「请在电脑上打开」的提示页。口令不进路由
    // 状态与诊断(提示页从内存取走可复制的链接),不合法的链接同样落到提示页、什么都不留。
    if (receiveProviderShareLinkIntent(path)) return PROVIDER_SHARE_LINK_ROUTE;
    // 加入自建中转(扫电脑上的二维码):加入码只留在内存,加入页不带参数;不合法的链接同样
    // 落到加入页显示「链接无效」,什么都不留。
    if (receiveRelayJoinIntent(path)) return RELAY_JOIN_ROUTE;
    const invitationUrl = /^\/(?:shared-session|shared-task\/join)\?/.test(path) ? `cindy:/${path}` : path;
    if (receiveSharedTaskInvitationIntent(invitationUrl)) return '/shared-session';
    // path 可能是完整 URL('cindycn://auth?code=...')或路径('/auth?code=...'),统一取出 pathname。
    const noScheme = path.replace(/^[a-zA-Z][\w+.-]*:\/\//, '/');
    const pathname = noScheme.split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
    const schemeMatch = /^([a-zA-Z][\w+.-]*):\/\//.exec(path);
    const supportedScheme = !schemeMatch || new Set([
      ...allDeepLinkSchemes(),
      'cindycn',
      'cindydev',
    ]).has(schemeMatch[1]);
    // Shared task links use the stable cross-client contract
    // cindy://session/<id>?device=<deviceId>&message=<clientId>, while Expo's
    // page route is plural and reads deviceId/focusClientId.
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
          // Ignore malformed query pairs instead of forwarding replacement characters.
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
          // The route-owned ID comes from the validated path, never from a
          // query parameter that Expo could merge over the dynamic segment.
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
    // OAuth 冷启动回首页；热回跳不导航，保留正在处理授权的页面。
    // PKCE 仍由 AuthProvider 的独立 Linking 监听处理。其余深链沿用原规则。
    const device = /^(?:(?:cindy|cindycn|cindydev):\/\/|\/)devices\/([A-Za-z0-9_-]{1,128})$/.exec(path);
    if (device) return '/devices/manage/' + device[1];
    if (pathname === '/auth') return initial ? '/' : null;
    // A restored launch URL is not proof of an unconsumed share. On cold start,
    // let IncomingShareBridge navigate only after reading an actual pending batch.
    // Warm callbacks must not race that bridge with a second navigation.
    if (pathname === '/expo-sharing') return initial ? '/' : null;
    // Invalid invitations must not leave secrets in router state or diagnostics.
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
    // 分享口令与中转加入码绝不随原始链接进路由状态。
    if (isProviderShareLinkPath(path)) return PROVIDER_SHARE_LINK_ROUTE;
    if (isDesktopEntryLink(path)) return initial ? '/' : null;
    return isRelayJoinPath(path) ? RELAY_JOIN_ROUTE : path;
  }
}
