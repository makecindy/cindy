// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import SharedSessionScreen from '../../app/shared-session';

const h = vi.hoisted(() => ({
  params: {} as { mode?: string },
  router: { replace: vi.fn(), push: vi.fn() },
  link: { sharedTaskAvailable: true, invoke: vi.fn(), openLink: vi.fn(), closeLink: vi.fn(), readDeviceList: vi.fn() },
  api: { list: vi.fn(), get: vi.fn(), leave: vi.fn(), transportPolicy: vi.fn() },
  store: { getSessions: vi.fn(() => [] as unknown[]), removeDevice: vi.fn(), setDeviceSessions: vi.fn(), upsertDeviceSession: vi.fn() },
  t: (key: string, options?: { count?: number }) => options?.count === undefined ? key : key + ':' + options.count,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t }) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => undefined) } }));
vi.mock('@/config/env', () => ({ DEVICE_LINK_API_BASE_URL: 'https://relay.example.test', getOfficialDeviceLinkApiBaseUrl: () => 'https://relay.example.test', APP_SCHEME: 'cindy' }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('lucide-react-native', () => ({ Check: () => null, Laptop: () => null, Link: () => null, Users: () => null, Clock: () => null, FileText: () => null }));
vi.mock('@/device-link/accessRevoked', () => ({ markDeviceAccessRevoked: vi.fn() }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { Stack: { Screen: () => null }, useLocalSearchParams: () => h.params, useRouter: () => h.router, useFocusEffect: (effect: () => void) => useEffect(effect, [effect]) };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true, accountGeneration: 1, user: { name: 'Account Guest' } }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/useSharedTaskApi', () => ({ useSharedTaskApi: () => h.api }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: h.store }));
vi.mock('@/session/useSharedTaskConfirmation', () => ({ useSharedTaskConfirmation: () => ({ confirm: vi.fn(), dialog: null }) }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('xdt-ios-action-sheet', () => ({ iosBottomActionSheetAvailable: false, showIosBottomActionSheet: vi.fn() }));
vi.mock('react-native', () => ({
  ActionSheetIOS: {}, Alert: { alert: vi.fn() }, AppState: { currentState: 'active' }, Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'android' },
  Modal: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'dialog' }, children),
  AccessibilityInfo: { setAccessibilityFocus: vi.fn() }, findNodeHandle: () => null,
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Pressable: ({ children, onPress, accessibilityLabel, accessibilityState }: { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string; accessibilityState?: { selected?: boolean } }) => createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel, 'aria-selected': accessibilityState?.selected }, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('main', null, children),
  StyleSheet: { create: (value: unknown) => value },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: { children?: ReactNode }) => children }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children), TextInput: () => null,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  ScreenBackButton: ({ onPress }: { onPress: () => void }) => createElement('button', { onClick: onPress }, 'back'),
  MainWindowActionButton: ({ action }: { action: { label: string; disabled?: boolean; busy?: boolean; onPress: () => void } }) => createElement('button', { disabled: action.disabled || action.busy, onClick: action.onPress }, action.label),
  MainWindowRowButton: ({ children, onPress, accessibilityLabel }: { children?: ReactNode; onPress: () => void; accessibilityLabel?: string }) => createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel }, children),
  MainWindowEmptyState: ({ title, copy, children }: { title: string; copy: string; children?: ReactNode }) => createElement('section', null, title, copy, children),
}));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({ SimpleStackHeader: () => null, simpleScreenSafeAreaEdges: () => [], simpleScrollInsetProps: {}, simpleScrollScreenSafeAreaEdges: () => [] }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {}, mode: 'light' }), useThemedStyles: () => ({}) }));
vi.mock('@/theme/wallpaper', async importOriginal => ({
  ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useWallpaper: () => ({ selected: 'none', appearance: { visibility: 100, blur: 0 } }),
}));
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
const ownedIds = ['a', 'b', 'c'];
const owned = (id: string) => ({ sharedTaskId: id, sessionId: 'task-' + id, title: 'Owned ' + id, ownerAccountId: 'owner', hostDeviceId: 'host', sessionSource: 'chat' });
const detail = (guests: number) => ({ status: 'active', memberLabels: Array.from({ length: guests }, (_, index) => ({ memberId: 'member-' + index, displayName: 'Guest ' + index })) });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
type Pending = { id: string } & ReturnType<typeof deferred<unknown>>;
function pendingDetails(): Pending[] {
  const calls: Pending[] = [];
  h.api.get.mockImplementation((id: string) => {
    const request = { id, ...deferred<unknown>() };
    calls.push(request);
    return request.promise;
  });
  return calls;
}
let element: HTMLDivElement;
let root: Root;
async function render() { await act(async () => root.render(createElement(SharedSessionScreen))); }
async function click(label: string) {
  const button = [...element.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === label || node.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}
const tabText = (label: string) => element.querySelector(`button[aria-label="${label}"]`)!.textContent;
const rowMetadata = (title: string) => [...element.querySelectorAll('span')].find((span) => span.textContent === title)!.nextElementSibling!.textContent;
async function settle(calls: Pending[], guests: number) {
  await act(async () => calls.forEach((call) => call.resolve(detail(guests))));
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers(); vi.clearAllMocks(); h.params = {};
  setMobileAuthOwner('owner'); h.link.sharedTaskAvailable = true;
  h.api.list.mockResolvedValue([]); h.api.get.mockResolvedValue(detail(0));
  h.store.getSessions.mockReturnValue([]);
  h.link.readDeviceList.mockResolvedValue({ devices: [{ deviceId: 'host', name: 'Test computer' }] });
  element = document.createElement('div'); root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); });
it('requests every owned detail before the first one resolves, on mount and again on every tick', async () => {
  h.params = { mode: 'manage' };
  h.api.list.mockResolvedValue(ownedIds.map(owned));
  const calls = pendingDetails();
  await render();
  expect(h.api.get).toHaveBeenCalledTimes(3);
  expect(calls.map((call) => call.id)).toEqual(ownedIds);
  expect(h.link.readDeviceList).not.toHaveBeenCalled();
  await settle(calls, 1);
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(h.api.get).toHaveBeenCalledTimes(6);
  expect(calls.slice(3).map((call) => call.id)).toEqual(ownedIds);
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(1);
  await settle(calls.slice(3), 1);
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(2);
});
it('keeps the other rows and their guest counts when one detail request fails', async () => {
  h.api.list.mockResolvedValue(ownedIds.map(owned));
  const requests = new Map(ownedIds.map((id) => [id, { id, ...deferred<unknown>() }] as [string, Pending]));
  h.api.get.mockImplementation((id: string) => requests.get(id)!.promise);
  await render();
  await click('sharedTask.tabOwned');
  await act(async () => { requests.get('a')!.resolve(detail(2)); requests.get('c')!.resolve(detail(1)); });
  expect(h.api.get).toHaveBeenCalledWith('b');
  await act(async () => requests.get('b')!.reject(new Error('offline')));
  expect(h.api.get.mock.calls.map(([id]) => id)).toEqual(ownedIds);
  expect(rowMetadata('Owned a')).toBe('Test computer · sharedTask.guestCount:2');
  expect(rowMetadata('Owned b')).toBe('Test computer');
  expect(rowMetadata('Owned c')).toBe('Test computer · sharedTask.guestCount:1');
  expect(element.textContent).not.toContain('sharedTask.retry');
  expect(h.link.readDeviceList).toHaveBeenCalledTimes(1);
});
it('ignores details that settle after the user left the owned tab', async () => {
  h.api.list.mockResolvedValue(ownedIds.map(owned));
  const calls = pendingDetails();
  await render();
  await click('sharedTask.tabOwned');
  const stale = [...calls];
  await click('sharedTask.join');
  h.api.get.mockResolvedValue(detail(1));
  await click('sharedTask.tabOwned');
  expect(rowMetadata('Owned a')).toBe('Test computer · sharedTask.guestCount:1');
  await settle(stale, 9);
  expect(rowMetadata('Owned a')).toBe('Test computer · sharedTask.guestCount:1');
  expect(rowMetadata('Owned b')).toBe('Test computer · sharedTask.guestCount:1');
  expect(rowMetadata('Owned c')).toBe('Test computer · sharedTask.guestCount:1');
});
it('keeps the management badge count unchanged across a tick', async () => {
  h.params = { mode: 'manage' };
  h.api.list.mockResolvedValue(ownedIds.map(owned));
  h.api.get.mockResolvedValue(detail(1));
  await render();
  expect(tabText('sharedTask.tabOwned')).toBe('sharedTask.tabOwned3');
  expect(tabText('sharedTask.joinedTab')).toBe('sharedTask.joinedTab0');
  const lists = h.api.list.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(tabText('sharedTask.tabOwned')).toBe('sharedTask.tabOwned3');
  expect(tabText('sharedTask.joinedTab')).toBe('sharedTask.joinedTab0');
  expect(h.api.list).toHaveBeenCalledTimes(lists + 1);
  expect(h.api.get).toHaveBeenCalledTimes(6);
});
it('keeps the join tab badge fed by the task list on every tick', async () => {
  h.api.list.mockResolvedValue(ownedIds.map(owned));
  await render();
  expect(tabText('sharedTask.tabOwned')).toBe('sharedTask.tabOwned3');
  expect(h.api.get).not.toHaveBeenCalled();
  h.api.list.mockResolvedValue(ownedIds.slice(0, 2).map(owned));
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(h.api.list).toHaveBeenCalledTimes(2);
  expect(tabText('sharedTask.tabOwned')).toBe('sharedTask.tabOwned2');
  expect(h.api.get).not.toHaveBeenCalled();
});
