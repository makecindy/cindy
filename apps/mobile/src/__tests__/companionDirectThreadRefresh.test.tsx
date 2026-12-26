// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CompanionDirectMessages from '../../app/companions/direct/[threadId]';

const h = vi.hoisted(() => ({
  value: null as unknown,
  refresh: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  control: null as null | { refreshing: boolean; onRefresh: () => void },
  settle: null as null | (() => void),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    ActivityIndicator: () => null,
    RefreshControl: ({ refreshing, onRefresh }: { refreshing: boolean; onRefresh: () => void }) => {
      h.control = { refreshing, onRefresh };
      return null;
    },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('div', { 'data-testid': testID }, children),
  };
});
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useFocusEffect: (fn: () => void) => useEffect(fn, [fn]),
    useLocalSearchParams: () => ({ deviceId: 'pc-1', botId: 'bot-1', threadId: 'thread-1' }),
    useRouter: () => ({}),
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const { createElement } = await import('react');
  return { SafeAreaView: ({ children }: { children?: ReactNode }) => createElement('div', null, children) };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-a' } }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
vi.mock('@/theme/useFocusedCompanionWallpaper', () => ({ useFocusedCompanionWallpaper: () => undefined }));
vi.mock('@/theme/wallpaper', () => ({ companionWallpaperKey: () => 'companion', useWallpaper: () => null }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => ({ supported: false, actors: [] }) }));
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return { Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children) };
});
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: () => null,
  simpleScrollInsetProps: {},
  simpleScrollScreenSafeAreaEdges: () => [],
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => ({ subscribe: h.subscribe, unsubscribe: h.unsubscribe }) }));
vi.mock('@/device-link/focusedTopicSubscription', () => ({ startFocusedTopicSubscription: () => () => undefined }));
vi.mock('@/device-link/remoteResourceCache', () => ({
  cachedBotItem: () => null,
  readRemoteResourceSnapshot: async () => undefined,
  remoteResourceCacheRevision: () => 0,
  subscribeRemoteResourceCache: () => () => undefined,
}));
vi.mock('@cindy/device-link', () => ({ resolveRemoteText: (text: unknown) => (typeof text === 'string' ? text : '') }));
vi.mock('@/session/CompanionDirectMessageList', async () => {
  const { createElement } = await import('react');
  return {
    CompanionDirectMessageList: ({ children, refreshControl }: { children?: ReactNode; refreshControl?: ReactNode }) =>
      createElement('div', null, refreshControl, children),
  };
});
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/session/useRemoteCompanionQuery', async () => {
  const { useState } = await import('react');
  return {
    useRemoteCompanionQuery: () => {
      const [settledRevision, setSettledRevision] = useState(0);
      h.settle = () => setSettledRevision((count) => count + 1);
      return { value: h.value, error: false, online: true, hostOffline: false, refresh: h.refresh, settledRevision };
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const thread = {
  ok: true,
  thread: { id: 'thread-1', botAId: 'bot-1', botBId: 'bot-2', botAName: 'Alpha', botBName: 'Beta', messages: [] },
};
let root: Root;

beforeEach(() => {
  h.value = thread;
  h.refresh.mockReset();
  h.control = null;
  h.settle = null;
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it('ends the pull-to-refresh spinner once the read settles even when the thread object is unchanged', async () => {
  await act(async () => root.render(createElement(CompanionDirectMessages)));
  expect(h.control?.refreshing).toBe(false);

  await act(async () => { h.control!.onRefresh(); });
  expect(h.refresh).toHaveBeenCalledTimes(1);
  expect(h.control?.refreshing).toBe(true);

  await act(async () => { h.settle!(); });
  expect(h.control?.refreshing).toBe(false);
});

it('still ends the pull-to-refresh spinner through the fallback when the read never settles', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => root.render(createElement(CompanionDirectMessages)));
  expect(h.control?.refreshing).toBe(false);

  await act(async () => { h.control!.onRefresh(); });
  expect(h.control?.refreshing).toBe(true);

  await act(async () => { vi.advanceTimersByTime(7999); });
  expect(h.control?.refreshing).toBe(true);

  await act(async () => { vi.advanceTimersByTime(1); });
  expect(h.control?.refreshing).toBe(false);
});
