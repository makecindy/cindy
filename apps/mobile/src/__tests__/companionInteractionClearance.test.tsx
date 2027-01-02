// @vitest-environment jsdom
import { act, createContext, useEffect, useImperativeHandle, useState, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const phone = vi.hoisted(() => ({ os: 'android', width: 443, height: 986 }));
vi.mock('@/session/SidebarToggleEcho', () => ({ SidebarToggleEcho: () => null, SidebarToggleTouches: ({ children }: any) => children }));
vi.mock('react-native-reanimated', () => ({ default: {} }));
vi.mock('expo-image', () => ({ Image: {} }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-router', () => ({
  useSegments: () => ['sessions', '[sessionId]'],
  useGlobalSearchParams: () => ({}),
}));
vi.mock('expo-router/react-navigation', () => ({
  useIsFocused: () => true, NavigationContext: createContext(null), NavigationRouteContext: createContext(null),
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  usePaneViewport: () => ({ width: phone.width, height: phone.height }),
  PaneViewportProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { surface: 'white' } }) }));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => ({ selected: 'none', appearance: null }) }));
vi.mock('@/session/NativeResidentHistory', () => ({
  NativeHistoryHost: null, NativeHistorySlot: null, needsResidentHistoryUpgrade: false,
}));
vi.mock('@/session/ResidentHomeList', () => ({ useResidentHomeListContextBridge: (children: ReactNode) => children,
  useSessionPaneLayout: () => ({ detail: { x: 0, width: 400 } }) }));
vi.mock('@/session/webviewRuntimeAssets', () => ({ clearWebViewRuntimeCache: () => {} }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { releaseIdleMessageCaches: () => {} },
  RemoteSessionStoreSubscriptionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  Platform: { get OS() { return phone.os; }, select: (values: Record<string, unknown>) => values[phone.os] ?? values.default },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  View: ({ children, ref, style, onLayout }: {
    children?: ReactNode; ref?: Ref<unknown>; style?: unknown; onLayout?: () => void;
  }) => {
    useImperativeHandle(ref, () => ({
      measureInWindow: (report: (...frame: number[]) => void) => report(0, 0, phone.width, phone.height),
    }), []);
    useEffect(() => { onLayout?.(); }, [onLayout]);
    const { overflow, height } = Object.assign({}, ...[style].flat(3).filter(Boolean)) as { overflow?: string; height?: number };
    return <div data-clip-height={overflow === 'hidden' ? height : undefined}>{children}</div>;
  },
}));

import { RecentMessageHistories, RecentMessageHistoriesProvider } from '@/session/RecentMessageHistories';
import { recentTaskKey, rememberRecentTask } from '@/session/recentTasks';
import {
  mobileMessageListBottomPadding, mobileMessageListEndOffset, resolveSessionContentBottomInset,
} from '@/session/messageScroll';
import { spacing } from '@/theme/tokens';

const HISTORY = 2400;
const EXPANDED_CARD = 220;
const COLLAPSED_CARD = 44;
let container: HTMLDivElement;
let root: Root;

function CardList({ inset, composer, account }: { inset: number | undefined; composer: number; account: string }) {
  const [collapsed, setCollapsed] = useState(false);
  const card = collapsed ? COLLAPSED_CARD : EXPANDED_CARD;
  const padding = mobileMessageListBottomPadding(composer, inset);
  const contentHeight = HISTORY + card + padding;
  const offset = mobileMessageListEndOffset({ contentHeight, viewportHeight: phone.height, offsetY: 0 });
  return <button data-account={account} data-collapsed={collapsed} data-card-bottom={HISTORY + card - offset}
    onClick={() => setCollapsed(value => !value)} />;
}
function Conversation({ composer, composerEditable = true, account = 'first' }: {
  composer: number; composerEditable?: boolean; account?: string;
}) {
  const inset = resolveSessionContentBottomInset({
    bottomOverlayHeight: composer,
    companionInlineInteraction: true,
    inlineFeedbackInteraction: false,
    shareSelectionActive: false,
    composerSlot: composerEditable ? 'editable' : 'pending-interaction',
    nativeComposerFrameAvailable: phone.os === 'ios',
    inlineGap: spacing.md,
  });
  return <RecentMessageHistoriesProvider>
    <RecentMessageHistories key={account} activeKey={recentTaskKey({ deviceId: 'computer', sessionId: 'topic' })} bottomInset={composer}>
      <CardList key={account} inset={inset} composer={composer} account={account} />
    </RecentMessageHistories>
  </RecentMessageHistoriesProvider>;
}
async function show(props: Parameters<typeof Conversation>[0]) {
  await act(async () => root.render(<Conversation {...props} />));
}
const card = () => container.querySelector('button')!;
function spaceAboveComposer() {
  const clip = card().closest('[data-clip-height]')!;
  return Number(clip.getAttribute('data-clip-height')) - Number(card().dataset.cardBottom);
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  phone.os = 'android';
  phone.height = 986;
  rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'computer', deviceName: 'Computer', sessionId: 'topic' } });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); });

it.each(['android', 'ios'])('lets the whole diagnostic card scroll above the composer on %s, expanded or collapsed', async os => {
  phone.os = os;
  await show({ composer: 118 });
  expect(spaceAboveComposer()).toBe(spacing.md);
  await act(async () => card().click());
  expect(card().dataset.collapsed).toBe('true');
  expect(spaceAboveComposer()).toBe(spacing.md);
  await act(async () => card().click());
  expect(card().dataset.collapsed).toBe('false');
  expect(spaceAboveComposer()).toBe(spacing.md);
});

it('follows composer growth without resetting the card', async () => {
  await show({ composer: 96 });
  await act(async () => card().click());
  for (const composer of [96, 180, 280, 96]) {
    await show({ composer });
    expect(spaceAboveComposer()).toBe(spacing.md);
    expect(card().dataset.collapsed).toBe('true');
  }
});

it('keeps the card clear in a keyboard-sized viewport', async () => {
  phone.height = 620;
  await show({ composer: 118 });
  expect(spaceAboveComposer()).toBe(spacing.md);
});

it('keeps the card clear after switching accounts', async () => {
  await show({ composer: 118 });
  await show({ composer: 132, account: 'second' });
  expect(card().dataset.account).toBe('second');
  expect(spaceAboveComposer()).toBe(spacing.md);
});

it('adds no composer space when another request has replaced the composer', () => {
  expect(resolveSessionContentBottomInset({
    bottomOverlayHeight: 24,
    companionInlineInteraction: true,
    inlineFeedbackInteraction: false,
    shareSelectionActive: false,
    composerSlot: 'pending-interaction',
    nativeComposerFrameAvailable: false,
    inlineGap: spacing.md,
  })).toBe(spacing.md);
});
