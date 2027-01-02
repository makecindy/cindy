// @vitest-environment jsdom
import { act, createElement, memo, useMemo, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotDirectMessageItem } from '@cindy/maker-shared/botDirectMessage';
import { darkColors, lightColors, type ThemeColors } from '@/theme/tokens';

const h = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const messages: readonly BotDirectMessageItem[] = [
    {
      id: 'm1',
      sequence: 1,
      senderBotId: 'bot-peer',
      senderBotName: 'FallbackPeer',
      recipientBotId: 'bot-self',
      recipientBotName: 'FallbackSelf',
      content: 'hello from peer',
      createdAt: 1700000000000,
    },
  ];
  const threadValue = {
    ok: true as const,
    thread: {
      id: 'thread-1',
      botAId: 'bot-self',
      botAName: 'FallbackSelf',
      botBId: 'bot-peer',
      botBName: 'FallbackPeer',
      messages,
    },
  };
  return {
    themeColors: null as ThemeColors | null,
    online: false,
    cacheRevision: 0,
    cachedTitle: null as string | null,
    cachedAvatar: undefined as { kind: string; value: string } | undefined,
    listeners,
    messages,
    threadValue,
    refresh: vi.fn(),
    extraData: undefined as unknown,
    renderItemCount: 0,
    refreshControl: null as null | { refreshing: boolean; onRefresh: () => void },
    settle: null as null | (() => void),
    bumpCache(title: string, avatar?: { kind: string; value: string }) {
      this.cachedTitle = title;
      this.cachedAvatar = avatar;
      this.cacheRevision += 1;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const flatten = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return typeof style === 'object' ? (style as Record<string, unknown>) : {};
  };
  const view = ({ children, testID, style }: { children?: ReactNode; testID?: string; style?: unknown }) => {
    const flat = flatten(style);
    return createElement('div', {
      'data-testid': testID,
      'data-bg': typeof flat.backgroundColor === 'string' ? flat.backgroundColor : undefined,
    }, children);
  };
  return {
    ActivityIndicator: () => null,
    RefreshControl: ({ refreshing, onRefresh }: { refreshing: boolean; onRefresh: () => void }) => {
      h.refreshControl = { refreshing, onRefresh };
      return null;
    },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: view,
    Text: view,
  };
});

vi.mock('@legendapp/list/react-native', () => {
  const MemoizedCell = memo(function MemoizedCell({
    itemKey,
    data,
    extraData,
    renderItem,
    index,
    item,
  }: {
    itemKey: string;
    data: readonly unknown[];
    extraData: unknown;
    renderItem: (info: { item: unknown; index: number }) => ReactNode;
    index: number;
    item: unknown;
  }) {
    const rendered = useMemo(() => {
      h.renderItemCount += 1;
      return renderItem({ item, index });
    }, [itemKey, data, extraData]);
    return createElement('div', { 'data-item-key': itemKey }, rendered);
  });

  return {
    LegendList: ({
      data,
      extraData,
      keyExtractor,
      renderItem,
      refreshControl,
    }: {
      data: readonly unknown[];
      extraData?: unknown;
      keyExtractor?: (item: unknown, index: number) => string;
      renderItem: (info: { item: unknown; index: number }) => ReactNode;
      refreshControl?: ReactNode;
    }) => {
      h.extraData = extraData;
      return createElement(
        'div',
        null,
        refreshControl,
        data.map((item, index) => {
          const itemKey = keyExtractor ? keyExtractor(item, index) : String(index);
          return createElement(MemoizedCell, {
            key: itemKey,
            itemKey,
            data,
            extraData,
            renderItem,
            index,
            item,
          });
        }),
      );
    },
  };
});

vi.mock('react-native-safe-area-context', async () => {
  const { createElement } = await import('react');
  return { SafeAreaView: ({ children }: { children?: ReactNode }) => createElement('div', null, children) };
});
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ deviceId: 'pc-1', botId: 'bot-self', threadId: 'thread-1' }),
  useRouter: () => ({ back: vi.fn(), replace: vi.fn() }),
  useFocusEffect: () => undefined,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-a' } }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: h.themeColors ?? tokens.lightColors }),
    useThemedStyles: (make: (colors: ThemeColors) => unknown) => make(h.themeColors ?? tokens.lightColors),
  };
});
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
vi.mock('@/theme/useFocusedCompanionWallpaper', () => ({ useFocusedCompanionWallpaper: () => undefined }));
vi.mock('@/theme/wallpaper', () => ({ companionWallpaperKey: () => 'companion', useWallpaper: () => null }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => ({ supported: false, actors: [] }) }));
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/RemoteCompanionAvatar', async () => {
  const { createElement } = await import('react');
  return {
    RemoteCompanionAvatar: ({ name, avatar, online }: { name: string; avatar?: { value: string }; online: boolean }) =>
      createElement('span', {
        'data-testid': 'companion.avatar',
        'data-name': name,
        'data-avatar': avatar?.value ?? '',
        'data-online': String(online),
      }),
  };
});
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: () => null,
  simpleScrollInsetProps: {},
  simpleScrollScreenSafeAreaEdges: () => [],
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('@/device-link/focusedTopicSubscription', () => ({
  startFocusedTopicSubscription: () => () => undefined,
}));
vi.mock('@/device-link/remoteResourceCache', () => ({
  cachedBotItem: (_userId: string, _kind: string, _deviceId: string, id: string) =>
    id === 'bot-peer' && h.cachedTitle
      ? { display: { title: h.cachedTitle, avatar: h.cachedAvatar } }
      : null,
  readRemoteResourceSnapshot: async () => undefined,
  remoteResourceCacheRevision: () => h.cacheRevision,
  subscribeRemoteResourceCache: (listener: () => void) => {
    h.listeners.add(listener);
    return () => { h.listeners.delete(listener); };
  },
}));
vi.mock('@cindy/device-link', () => ({
  resolveRemoteText: (text: unknown) => (typeof text === 'string' ? text : ''),
}));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/session/useRemoteCompanionQuery', async () => {
  const { useState } = await import('react');
  return {
    useRemoteCompanionQuery: () => {
      const [settledRevision, setSettledRevision] = useState(0);
      h.settle = () => setSettledRevision((count) => count + 1);
      return {
        value: h.threadValue,
        error: null,
        online: h.online,
        hostOffline: !h.online,
        refresh: h.refresh,
        settledRevision,
      };
    },
  };
});

import CompanionDirectMessages from '../../app/companions/direct/[threadId]';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.themeColors = lightColors;
  h.online = false;
  h.cacheRevision = 0;
  h.cachedTitle = null;
  h.cachedAvatar = undefined;
  h.extraData = undefined;
  h.renderItemCount = 0;
  h.refreshControl = null;
  h.settle = null;
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
});

it('refreshes mounted direct-message rows when snapshot metadata, theme, or online state change without redrawing on unrelated rerenders', async () => {
  await act(async () => root.render(createElement(CompanionDirectMessages)));
  const row = () => host.querySelector('[data-testid="companion.directMessage.peer"]');
  const avatar = () => host.querySelector('[data-testid="companion.avatar"]');
  const bubbleBgs = () => Array.from(row()?.querySelectorAll('[data-bg]') ?? []).map((el) => el.getAttribute('data-bg'));

  expect(row()?.textContent).toContain('FallbackPeer');
  expect(avatar()?.getAttribute('data-name')).toBe('FallbackPeer');
  expect(avatar()?.getAttribute('data-avatar')).toBe('');
  expect(avatar()?.getAttribute('data-online')).toBe('false');
  expect(bubbleBgs()).toContain(lightColors.surfaceChip);

  await act(async () => {
    h.bumpCache('ResolvedPeerName', { kind: 'file', value: 'avatar-1.png' });
  });
  expect(row()?.textContent).toContain('ResolvedPeerName');
  expect(avatar()?.getAttribute('data-name')).toBe('ResolvedPeerName');
  expect(avatar()?.getAttribute('data-avatar')).toBe('avatar-1.png');

  h.online = true;
  h.themeColors = darkColors;
  await act(async () => root.render(createElement(CompanionDirectMessages)));
  expect(avatar()?.getAttribute('data-online')).toBe('true');
  expect(bubbleBgs()).toContain(darkColors.surfaceChip);

  const stableExtraData = h.extraData;
  h.renderItemCount = 0;
  await act(async () => { h.refreshControl!.onRefresh(); });
  expect(h.refreshControl?.refreshing).toBe(true);
  await act(async () => { h.settle!(); });
  expect(h.refreshControl?.refreshing).toBe(false);
  expect(h.extraData).toBe(stableExtraData);
  expect(h.renderItemCount).toBe(0);
});
