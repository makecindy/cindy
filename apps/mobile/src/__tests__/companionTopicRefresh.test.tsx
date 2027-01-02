// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteResource } from '@cindy/device-link';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';

const h = vi.hoisted(() => ({ invoke: vi.fn(), unread: 0, focused: true, push: vi.fn(), sheetClosed: () => {} }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ barEdge: 'none', width: 390, height: 844, insets: { top: 0, bottom: 0, left: 0, right: 0 } }) }));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: 'ios' },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Keyboard: { dismiss: () => undefined },
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Pressable: ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string }) =>
    createElement('button', { onClick: onPress, 'data-testid': testID }, typeof children === 'function' ? null : children),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1, user: { id: 'u' } }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('span', { 'data-testid': testID }, children) }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }), useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.lightColors) };
});
vi.mock('lucide-react-native', () => ({ ChevronLeft: () => null, Settings2: () => null, LayoutGrid: () => null, MessagesSquare: () => null }));
vi.mock('react-native-svg', () => ({ default: () => null, Defs: () => null, LinearGradient: () => null, Rect: () => null, Stop: () => null }));
vi.mock('@/session/SessionSidebarToggle', () => ({ SessionSidebarToggle: () => null }));
vi.mock('@/session/HomeHeaderGlassButton', () => ({ HomeHeaderGlassButton: ({ onPress, testID, children }: { onPress?: () => void; testID?: string; children?: ReactNode }) =>
  createElement('button', { onClick: onPress, 'data-testid': testID }, children) }));
vi.mock('@/session/CompanionListRow', () => ({ CompanionTime: () => null }));
vi.mock('@/session/TopicRenameMenu', () => ({ TopicRenameMenu: ({ session, children }: { session: { title?: string } | null; children(bind: object): ReactNode }) => children({ title: session?.title }) }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { upsertDeviceSession: () => undefined } }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children, visible, onClose, onClosed }: { children?: ReactNode; visible: boolean; onClose(): void; onClosed(): void }) => {
  h.sheetClosed = onClosed;
  return visible ? createElement('section', null, children, createElement('button', { 'data-testid': 'close', onClick: onClose })) : null;
} }));
vi.mock('@/session/CompanionGlanceSheet', () => ({ CompanionGlanceSheet: () => null }));
vi.mock('@/session/CompanionProfileSheet', () => ({ CompanionProfileSheet: () => null }));
vi.mock('@/session/CloudHomeSwitchSheet', () => ({ CloudHomeSwitchSheet: () => null }));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({}) }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => ({ supported: false, actors: [] }) }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async () => null, write: async () => undefined, remove: async () => undefined, files: async () => [],
}) }));
vi.mock('@/device-link/localNetworkStatus', () => ({ useLocalNetworkStatus: () => 'available' }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'online', connectionEpoch: 1, getPresenceAvailability: () => true, invoke: h.invoke }),
  subscribeRemoteBotChanges: () => () => undefined,
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => void) => useEffect(effect, [effect]), useIsFocused: () => h.focused, useRouter: () => ({ push: h.push }),
    Stack: { Screen: () => null, Toolbar: () => null } };
});
import { CompanionHeader } from '@/session/CompanionHeader';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
const onTopicsCoverChange = vi.fn();
const press = (id: string) => act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
const reads = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:bots:get').length;
const reread = (display: object = {}) => act(async () => root.render(<CompanionHeader topicsEnabled sessionId="s1" deviceId="pc" deviceName="PC" online
  resource={{ ref: { kind: 'bot', collectionId: 'teammates', id: 'bot' }, display: { title: 'Cindy', topicUnreadCount: 1, topicPreview: 'Hi', topicTimestamp: 100, ...display } } as RemoteResource}
  onBack={() => {}} onSearch={() => {}} onTopicsCoverChange={onTopicsCoverChange} />));

beforeEach(async () => {
  h.unread = 1;
  h.invoke.mockReset().mockImplementation(async (_device: string, channel: string) => channel === 'local-db:bots:get'
    ? { dmThreadsSupported: true, canonicalSessionId: 's1', sessions: [{ id: 'topic', role: 'thread', status: 'active', unreadCount: h.unread,
      threadRoot: { rootSessionId: 's1', rootClientId: 'm1' } }] }
    : [{ id: 'topic', title: 'Topic', status: 'active', source: 'bot' }]);
  h.focused = true; h.push.mockClear();
  onTopicsCoverChange.mockClear();
  setMobileAuthOwner('account');
  host = document.createElement('div');
  root = createRoot(host);
  await reread();
});
afterEach(() => act(() => root.unmount()));

it('asks the computer again after every reread while the topic list is open, even when the summary is the same', async () => {
  expect(reads()).toBe(1);
  await press('companion.threadsButton');
  const opened = reads();
  h.unread = 3;
  await reread();
  expect(reads()).toBe(opened + 1);
  expect(host.querySelector('[data-testid="companion.threadsUnread"]')?.textContent).toBe('3');
  await reread();
  expect(reads()).toBe(opened + 2);
  await press('close');
  expect(reads()).toBe(opened + 2);
});

it('asks again only for a changed summary while the topic list is closed', async () => {
  await reread(); await reread();
  expect(reads()).toBe(1);
  await reread({ topicUnreadCount: 2 });
  expect(reads()).toBe(2);
  await reread({ topicUnreadCount: 2 });
  expect(reads()).toBe(2);
});

const covered = () => onTopicsCoverChange.mock.lastCall?.[0] ?? false;
const sheetGone = () => act(async () => h.sheetClosed());

it('covers the chat until the topic list has fully closed', async () => {
  expect(covered()).toBe(false);
  await press('companion.threadsButton');
  expect(covered()).toBe(true);
  await press('close');
  expect(covered()).toBe(true);
  await sheetGone();
  expect(covered()).toBe(false);
  expect(h.push).not.toHaveBeenCalled();
});

it('keeps the chat covered from choosing a topic until the chat is focused again', async () => {
  await press('companion.threadsButton');
  await press('companion.topic.topic');
  expect(covered()).toBe(true);
  await sheetGone();
  expect(h.push).toHaveBeenCalledOnce();
  expect(covered()).toBe(true);
  h.focused = false; await reread();
  expect(covered()).toBe(true);
  h.focused = true; await reread();
  expect(covered()).toBe(false);
  await press('companion.threadsButton');
  h.focused = false; await reread();
  h.focused = true; await reread();
  expect(covered()).toBe(true);
  await press('close'); await sheetGone();
  expect(covered()).toBe(false);
});

it('uncovers the chat when a chosen topic can no longer be opened or the list goes away', async () => {
  await press('companion.threadsButton');
  await press('companion.topic.topic');
  expect(host.querySelector('[data-testid="close"]')).toBeNull();
  setMobileAuthOwner('someone-else');
  await sheetGone();
  expect(h.push).not.toHaveBeenCalled();
  expect(covered()).toBe(false);
  await press('companion.threadsButton');
  expect(covered()).toBe(true);
  await act(async () => root.render(null));
  expect(covered()).toBe(false);
});
