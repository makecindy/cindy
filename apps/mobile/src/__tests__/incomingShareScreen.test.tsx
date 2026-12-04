// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  dismissTo: vi.fn(), replace: vi.fn(), select: vi.fn(), dispatch: vi.fn(),
  routes: [] as Array<{ name: string; params?: Record<string, string> }>,
  cachedSessions: [] as any[],
  prevent: false, onRemove: undefined as ((event: { data: { action: object }; repeat: () => void }) => void) | undefined,
  acknowledge: vi.fn(), readDevices: vi.fn(), invoke: vi.fn(async () => [] as any[]),
  openLink: vi.fn(async () => undefined), owner: { generation: 1 },
  revoked: new Set<string>(),
  roster: { items: [] as any[], loading: false, error: null, refresh: vi.fn(), isOnline: vi.fn(() => false) },
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' }, StyleSheet: { create: (x: unknown) => x, hairlineWidth: 0.5 },
  View: ({ children }: any) => el('div', null, children),
  ScrollView: ({ children }: any) => el('div', null, children),
  KeyboardAvoidingView: ({ children }: any) => el('div', null, children),
  Image: () => null, ActivityIndicator: () => null,
  Pressable: ({ children, onPress, disabled, testID, accessibilityLabel }: any) => el('button', { onClick: onPress, disabled, 'data-testid': testID, 'aria-label': accessibilityLabel },
    typeof children === 'function' ? children({ pressed: false }) : children),
  FlatList: ({ data, renderItem }: any) => el('div', null, data.map((item: any) => el('div', { key: item.key }, renderItem({ item })))),
}));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, FileText: () => null, Link: () => null, MessageSquare: () => null,
  Plus: () => null, RotateCw: () => null, Search: () => null, X: () => null }));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: any) => el('div', null, children) }));
vi.mock('expo-router', () => ({ useIsFocused: () => true, useRouter: () => ({ dismissTo: mock.dismissTo, replace: mock.replace }),
  useNavigation: () => ({ isFocused: () => true, dispatch: mock.dispatch, getState: () => ({ routes: mock.routes }) }) }));
vi.mock('expo-router/react-navigation', () => ({ usePreventRemove: (prevent: boolean, callback: typeof mock.onRemove) => {
  mock.prevent = prevent; mock.onRemove = callback;
} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (s: string) => s } }));
vi.mock('@/i18n/presentationLocalizer', () => ({ mobilePresentationLocalizer: undefined }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children), TextInput: ({ value, onChangeText, testID }: any) => el('input', { value, onInput: (event: any) => onChangeText(event.currentTarget.value), 'data-testid': testID }) }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null }));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({ SimpleStackHeader: ({ onBack }: any) => el('button', { onClick: onBack, 'data-testid': 'back' }, 'Back'), simpleScreenSafeAreaEdges: () => [] }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => mock.owner, isMobileAuthOwnerCurrent: () => true, subscribeMobileAuthOwner: () => () => undefined }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ readDeviceList: mock.readDevices,
  openLink: mock.openLink, invoke: mock.invoke, status: 'online', presenceVersion: 0 }) }));
vi.mock('@/device-link/revokedDevicesStore', () => ({ useRevokedDevices: () => mock.revoked }));
vi.mock('@/session/useTeammateRoster', () => ({ useTeammateRoster: () => mock.roster }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { getSessions: () => mock.cachedSessions } }));
vi.mock('@/session/incomingShare', async importOriginal => {
  const original = await importOriginal<typeof import('@/session/incomingShare')>();
  return { ...original, selectIncomingShareDestination: (...args: Parameters<typeof original.selectIncomingShareDestination>) => {
    mock.select(...args); return original.selectIncomingShareDestination(...args);
  } };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: any) => make(tokens.lightColors) };
});
import { __resetIncomingShareForTest, stageIncomingShareBatch, consumeIncomingShareBatch } from '@/session/incomingShare';
import IncomingShareScreen from '../../app/incoming-share';
import { parseNewSessionDeviceOptions, pickNewSessionDefaultDevice } from '@/session/newSession';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mock.dismissTo.mockReset();
  mock.routes = [];
  mock.cachedSessions = [];
  mock.invoke.mockResolvedValue([]);
  mock.roster.items = [];
  __resetIncomingShareForTest();
  Object.assign(mock.owner, { accountKey: 'global:account-a', accountId: 'account-a' });
  mock.acknowledge.mockReset();
  stageIncomingShareBatch([{ value: 'https://example.invalid/shared', shareType: 'url' } as any], mock.acknowledge, 'share-1');
  mock.prevent = false; mock.onRemove = undefined;
  container = document.createElement('div'); root = createRoot(container);
});
afterEach(async () => { await act(() => root.unmount()); });
const desktop = (deviceId: string, extra = {}) => ({ deviceId, name: deviceId, busy: false, isSelf: false,
  lastSeenAt: null, online: true, platform: 'darwin', remoteControlEnabled: true, ...extra });

// Integration regression: system share -> picker -> new task used to omit all
// device route params. The real new-task parser then had no selectable computer,
// leaving its selector and send action disabled. Exercise the production click
// and destination parser; native widgets/transport are the only UI boundaries.
it('hands the new-task screen eligible computers instead of an empty route', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first'), desktop('second'),
    desktop('disabled', { remoteControlEnabled: false }), desktop('phone', { platform: 'ios' })] });
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => ([...container.querySelectorAll('button')].find(button => button.textContent?.includes('composer.incomingShare.newTask')) as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledWith('share-1', 'new');
  const route = mock.dismissTo.mock.calls[0]![0];
  expect(route.pathname).toBe('/sessions/new');
  const options = parseNewSessionDeviceOptions(route.params.deviceOptions);
  expect(options.map(option => option.deviceId)).toEqual(['first', 'second']);
  expect(pickNewSessionDefaultDevice({ deviceOptions: options,
    routeDevice: { deviceId: route.params.deviceId, name: route.params.deviceName }, routeDeviceExplicit: false })?.deviceId).toBe('first');
});

it('retains the share without navigating when no eligible computer can create a task', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('disabled', { remoteControlEnabled: false })] });
  await act(async () => root.render(el(IncomingShareScreen)));
  const button = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('composer.incomingShare.newTask')) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  await act(() => button.click());
  expect(mock.select).not.toHaveBeenCalled();
  expect(mock.dismissTo).not.toHaveBeenCalled();
});

// Search must explain an empty result and recover without leaving the picker.
it('shows one empty search result and clears it without claiming the share', async () => {
  mock.readDevices.mockResolvedValue({ devices: [] });
  await act(async () => root.render(el(IncomingShareScreen)));
  const input = container.querySelector('input')!;
  await act(() => { input.value = 'missing target'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  expect(container.textContent?.match(/composer.incomingShare.noMatches/g)).toHaveLength(1);
  await act(() => (container.querySelector('[aria-label="composer.incomingShare.clearSearch"]') as HTMLButtonElement).click());
  expect(input.value).toBe('');
  expect(container.textContent).not.toContain('composer.incomingShare.noMatches');
  expect(mock.select).not.toHaveBeenCalled();
});

// #10428: the real chooser + mailbox must finish a blocked removal using the
// router's repeat capability. Previously usePreventRemove was a no-op here.
// The navigation boundary cannot complete direct replay while protected; repeat releases
// it before dispatch, matching Expo Router 58. No transport/native file writes.
function remove(action = { type: 'GO_BACK' }) {
  let completed = false;
  mock.dispatch.mockImplementation(() => {
    completed = !mock.prevent;
  });
  mock.onRemove!({ data: { action }, repeat: () => { mock.prevent = false; mock.dispatch(action); } });
  return completed;
}

it.each(['new', 'task', 'companion'])('hands off a pending share to %s and completes the blocked removal once', async target => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  mock.invoke.mockResolvedValue([{ id: 'task-a', title: 'existing task', status: 'active' }]);
  mock.roster.items = [{ key: 'companion', host: { deviceId: 'first', deviceName: 'first' }, item: {
    ref: { collectionId: 'bots', kind: 'bot', id: 'bot-a' },
    display: { title: 'companion' }, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'bot-task' } }],
  } }];
  let removed = false;
  mock.dismissTo.mockImplementation(() => { removed = remove({ type: 'DISMISS_TO' }); });
  await act(async () => root.render(el(IncomingShareScreen)));
  const button = target === 'new' ? container.querySelector('[data-testid="incomingShare.newTask"]')
    : [...container.querySelectorAll('button')].find(button => target === 'task'
      ? button.textContent?.includes('existing task') : button.getAttribute('aria-label') === 'companion, first');
  await act(() => (button as HTMLButtonElement).click());
  expect(removed).toBe(true);
  expect(mock.dispatch).toHaveBeenCalledOnce();
  expect(mock.select).toHaveBeenCalledWith('share-1', target === 'new' ? 'new' : target === 'task'
    ? JSON.stringify(['first', 'task-a']) : JSON.stringify(['first', 'resource', 'bots', 'bot', 'bot-a']));
  expect(mock.acknowledge).not.toHaveBeenCalled();
  await act(() => { expect(consumeIncomingShareBatch('share-1')).toBe(true); });
});

it.each([false, true])('leaves safely and durably dismisses after cancellation (native acknowledgement fails: %s)', async failed => {
  mock.readDevices.mockResolvedValue({ devices: [] });
  if (failed) mock.acknowledge.mockImplementationOnce(() => { throw new Error('INCOMING_SHARE_ACK_FAILED'); });
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => { expect(remove()).toBe(true); });
  expect(mock.dispatch).toHaveBeenCalledOnce();
  expect(mock.acknowledge).toHaveBeenCalledOnce();
  // Explicit cancellation always removes the share from the mailbox so it never replays on reopen.
  await act(() => { expect(consumeIncomingShareBatch('share-1')).toBe(false); });
});

// 入口/结果：真实 IncomingShareScreen 过滤离线宿主的伙伴与缓存任务；依据：离线伙伴和离线电脑缓存任务此前仍可点击，选后会永久卡住信箱；
// 缺口：原测试仅提供在线主机；最小反例：宿主 online=false 时伙伴按钮须 disabled 且缓存任务不渲染。
it('disables offline companions and omits cached tasks from offline computers', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('offline-mac', { online: false })] });
  mock.cachedSessions = [{ id: 'cached-task', deviceLinkDeviceId: 'offline-mac', title: 'Stale Cached Task', status: 'active' }];
  mock.roster.items = [{ key: 'offline-bot', host: { deviceId: 'offline-mac', deviceName: 'Offline Mac' }, item: {
    ref: { collectionId: 'bots', kind: 'bot', id: 'bot-off' },
    display: { title: 'Offline Bot' }, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'bot-off-s' } }],
  } }];
  await act(async () => root.render(el(IncomingShareScreen)));
  const botButton = container.querySelector('[aria-label="Offline Bot, Offline Mac"]') as HTMLButtonElement;
  expect(botButton.disabled).toBe(true);
  expect(container.textContent).not.toContain('Stale Cached Task');
  await act(() => botButton.click());
  expect(mock.select).not.toHaveBeenCalled();
  expect(mock.dismissTo).not.toHaveBeenCalled();
});

// 入口/结果：真实 IncomingShareScreen 在栈内已有 sessions/new 时保留原参数；依据：此前总是覆盖 deviceId/deviceOptions，会冲掉新建页已选目录或恢复草稿参数；
// 缺口：原测试无 navigation.getState().routes；最小反例：routes 含 sessions/new 时 dismissTo 只传 '/sessions/new'。
it('returns to an already-open new-task screen without overwriting its route params', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  mock.routes = [{ name: 'sessions/new' }, { name: 'incoming-share' }];
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledWith('share-1', 'new');
  expect(mock.dismissTo).toHaveBeenCalledExactlyOnceWith('/sessions/new');
});

// 入口/结果：真实 IncomingShareScreen 在多批次排队时交接当前批次；依据：选择目标后 currentBatch 切到另一待选批次，若未钉住交接批次会导致 usePreventRemove 误删排队中的旧批次；
// 缺口：原测试仅单一批次；最小反例：队列含 share-1 与 share-2 时交接 share-2 完成 dismissTo，share-1 不得被 acknowledge。
it('pins the handed-off batch so dismissing the chooser never discards another queued share', async () => {
  const secondAck = vi.fn();
  stageIncomingShareBatch([{ value: 'https://example.invalid/second', shareType: 'url' } as any], secondAck, 'share-2');
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  let removed = false;
  mock.dismissTo.mockImplementation(() => { removed = remove({ type: 'DISMISS_TO' }); });
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(removed).toBe(true);
  expect(mock.select).toHaveBeenCalledWith('share-2', 'new');
  expect(mock.acknowledge).not.toHaveBeenCalled();
  expect(secondAck).not.toHaveBeenCalled();
  await act(() => { expect(consumeIncomingShareBatch('share-1')).toBe(true); });
  await act(() => { expect(consumeIncomingShareBatch('share-2')).toBe(true); });
});

// 入口/结果：真实 IncomingShareScreen 在栈内已有带参 sessions/new 时完整保留参数；
// 依据：expo-router POP_TO 不带 merge 时传入无参路径会把目标页原有 params 覆盖成 {}，导致已选电脑和工作目录丢失；
// 缺口：原测试 routes 中 sessions/new 未携带 params；最小反例：含 deviceId/workingDir 时 dismissTo 必须原样透传。
it('preserves existing route params when returning to an already-open new-task screen', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  mock.routes = [
    { name: 'sessions/new', params: { deviceId: 'mac-b', deviceName: 'Mac B', workingDir: '/repo' } },
    { name: 'incoming-share' },
  ];
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledWith('share-1', 'new');
  expect(mock.dismissTo).toHaveBeenCalledExactlyOnceWith({
    pathname: '/sessions/new',
    params: { deviceId: 'mac-b', deviceName: 'Mac B', workingDir: '/repo' },
  });
});

// 入口/结果：真实 IncomingShareScreen 电脑不可达时清掉该电脑旧缓存任务；
// 依据：此前 invoke 失败后仍把 remoteSessionStore 缓存任务留在列表里，点击会卡死交接并导致下次打开反复弹页；
// 缺口：原测试 invoke 始终成功；最小反例：cachedSessions 有条目但 invoke 抛错后列表不得再显示该缓存任务。
it('removes stale cached tasks when a computer fails live session lookup', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('flaky-mac')] });
  mock.cachedSessions = [{ id: 'stale-1', deviceLinkDeviceId: 'flaky-mac', title: 'Stale Task', status: 'active' }];
  mock.invoke.mockRejectedValueOnce(new Error('host unreachable'));
  await act(async () => root.render(el(IncomingShareScreen)));
  expect(container.textContent).not.toContain('Stale Task');
  expect(container.textContent).toContain('composer.incomingShare.retry');
});

// 入口/结果：真实 IncomingShareScreen 在 readDeviceList 失败时允许点新建行重试，而非误报无设备且死锁；
// 依据：此前网络失败把新建任务置 disabled 并显示 devices.list.error.noDevice；
// 缺口：原测试未覆盖 readDeviceList 拒绝；最小反例：首次 readDevices reject 后按钮可点重试，重试成功后恢复可用。
it('offers retry on device list error instead of falsely claiming no computers', async () => {
  mock.readDevices.mockRejectedValueOnce(new Error('network down'))
    .mockResolvedValueOnce({ devices: [desktop('first')] });
  await act(async () => root.render(el(IncomingShareScreen)));
  const button = container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  expect(button.textContent).toContain('composer.incomingShare.retry');
  await act(async () => button.click());
  expect(mock.readDevices).toHaveBeenCalledTimes(2);
  expect(mock.select).not.toHaveBeenCalled();
  await act(() => button.click());
  expect(mock.select).toHaveBeenCalledWith('share-1', 'new');
});

// 入口/结果：真实 IncomingShareScreen 在搜索无匹配时不硬塞新建任务且不受局部加载失败屏蔽；
// 依据：此前无匹配搜索仍展示新建任务，且任一主机报错会隐藏 noMatches；
// 缺口：原测试在无错条件下搜索；最小反例：invoke 报错时搜不存在关键词须展示 noMatches 且隐藏新建任务。
it('hides unrelated new-task row and shows noMatches on unmatched search even with partial task errors', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  mock.invoke.mockRejectedValueOnce(new Error('partial failure'));
  await act(async () => root.render(el(IncomingShareScreen)));
  const input = container.querySelector('input')!;
  await act(() => { input.value = 'zzzz-missing'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  expect(container.querySelector('[data-testid="incomingShare.newTask"]')).toBeNull();
  expect(container.textContent).toContain('composer.incomingShare.noMatches');
});
