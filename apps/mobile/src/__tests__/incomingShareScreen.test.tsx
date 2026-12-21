// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  platform: 'ios',
  dismissTo: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => true), replace: vi.fn(), select: vi.fn(), dispatch: vi.fn(),
  routes: [] as Array<{ name: string; params?: Record<string, string> }>,
  routeIndex: undefined as number | undefined,
  cachedSessions: [] as any[],
  liveActivity: {} as Record<string, { phase?: string }>,
  runningSessions: new Set<string>(),
  preferredDevice: null as { deviceId: string; name: string } | null,
  prevent: false, onRemove: undefined as ((event: { data: { action: object }; repeat: () => void }) => void) | undefined,
  acknowledge: vi.fn(), readDevices: vi.fn(), invoke: vi.fn(async () => [] as any[]),
  readPreferences: vi.fn(async () => ({ device: mock.preferredDevice })),
  openLink: vi.fn(async () => undefined), owner: { generation: 1 },
  revoked: new Set<string>(),
  roster: { items: [] as any[], groupTargets: [] as any[], loading: false, error: null, refresh: vi.fn() },
  groups: { items: [] as any[], loading: false, error: null, supported: true, isOnline: (_host: any) => true, refresh: vi.fn() },
}));
vi.mock('react-native', () => ({
  Platform: { get OS() { return mock.platform; } }, StyleSheet: { create: (x: unknown) => x, hairlineWidth: 1 },
  View: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  ScrollView: ({ children }: any) => el('div', null, children),
  Image: ({ accessibilityLabel }: any) => el('img', { alt: accessibilityLabel }),
  ActivityIndicator: () => null,
  Pressable: ({ children, onPress, disabled, testID, accessibilityLabel }: any) => el('button', {
    onClick: (event: any) => {
      if (disabled) return;
      onPress?.({ stopPropagation: () => event?.stopPropagation?.() });
    },
    disabled,
    'data-testid': testID,
    'aria-label': accessibilityLabel,
  }, typeof children === 'function' ? children({ pressed: false }) : children),
  FlatList: ({ data, renderItem, ListHeaderComponent }: any) => el('div', { 'data-testid': 'destination-list' },
    ListHeaderComponent, data.map((item: any) => el('div', { key: item.key }, renderItem({ item })))),
}));
vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  FileText: () => null,
  Laptop: () => null,
  Link: () => null,
  MessageSquare: () => null,
  Pin: () => null,
  Plus: () => null,
  X: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children, style }: { children: ReactNode; style?: unknown }) => {
    const { paddingLeft, paddingRight } = Object.assign({}, ...[style].flat());
    return el('div', { 'data-testid': 'incomingShare.safeArea', 'data-padding-left': paddingLeft,
      'data-padding-right': paddingRight }, children);
  },
}));
vi.mock('expo-router', () => ({
  useIsFocused: () => true,
  useRouter: () => ({ dismissTo: mock.dismissTo, back: mock.back, canGoBack: mock.canGoBack, replace: mock.replace }),
  useNavigation: () => ({ isFocused: () => true, dispatch: mock.dispatch, getState: () => ({ routes: mock.routes, index: mock.routeIndex ?? mock.routes.length - 1 }) }),
}));
vi.mock('expo-router/react-navigation', () => ({
  usePreventRemove: (prevent: boolean, callback: typeof mock.onRemove) => {
    mock.prevent = prevent; mock.onRemove = callback;
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (s: string) => s } }));
vi.mock('@/i18n/presentationLocalizer', () => ({ mobilePresentationLocalizer: undefined }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children),
}));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => mock.owner,
  isMobileAuthOwnerCurrent: () => true,
  subscribeMobileAuthOwner: () => () => undefined,
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    readDeviceList: mock.readDevices,
    openLink: mock.openLink,
    invoke: mock.invoke,
    status: 'online',
    presenceVersion: 0,
  }),
}));
vi.mock('@/device-link/revokedDevicesStore', () => ({ useRevokedDevices: () => mock.revoked }));
vi.mock('@/session/HomeRosterContext', () => ({ useHomeRosterReader: () => null }));
vi.mock('@/session/useTeammateRoster', () => ({ useTeammateRoster: () => mock.roster }));
vi.mock('@/session/useBotGroupRoster', () => ({ useBotGroupRoster: () => mock.groups }));
vi.mock('@/session/BotGroupAvatars', () => ({
  BotGroupDuoAvatar: () => null,
  useBotGroupIdentities: () => (botId: string, label = '') => ({ botId, name: label }),
}));
vi.mock('@/session/BotGroupList', () => ({ OFFLINE_AVATAR_OPACITY: 0.45 }));
vi.mock('@/session/newSessionPreferenceStore', () => ({
  readNewSessionPreferences: mock.readPreferences,
}));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: {
    getSessions: () => mock.cachedSessions,
    getSessionLiveActivity: (sessionId: string) => mock.liveActivity[sessionId],
    isSessionRunning: (sessionId: string) => mock.runningSessions.has(sessionId),
  },
}));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: vi.fn(async () => undefined) }));
vi.mock('@/session/incomingShare', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/session/incomingShare')>();
  return {
    ...original,
    selectIncomingShareDestination: (...args: Parameters<typeof original.selectIncomingShareDestination>) => {
      mock.select(...args);
      return original.selectIncomingShareDestination(...args);
    },
  };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: any) => make(tokens.lightColors),
  };
});

import {
  __resetIncomingShareForTest,
  consumeIncomingShareBatch,
  discardIncomingShareBatch,
  incomingShareGroupDestination,
  stageIncomingShareBatch,
} from '@/session/incomingShare';
import type { ReactNode } from 'react';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import IncomingShareScreen from '../../app/incoming-share';
import { parseNewSessionDeviceOptions, pickNewSessionDefaultDevice } from '@/session/newSession';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mock.platform = 'ios';
  mock.dismissTo.mockReset();
  mock.back.mockReset();
  mock.canGoBack.mockReset().mockReturnValue(true);
  mock.replace.mockReset();
  mock.routes = [];
  mock.routeIndex = undefined;
  mock.cachedSessions = [];
  mock.liveActivity = {};
  mock.runningSessions = new Set();
  mock.preferredDevice = null;
  mock.invoke.mockResolvedValue([]);
  mock.roster.items = [];
  mock.groups.items = [];
  mock.groups.isOnline = () => true;
  __resetIncomingShareForTest();
  Object.assign(mock.owner, { accountKey: 'global:account-a', accountId: 'account-a' });
  mock.acknowledge.mockReset();
  stageIncomingShareBatch([{ value: 'https://example.invalid/shared', shareType: 'url' } as any], mock.acknowledge, 'share-1');
  mock.prevent = false; mock.onRemove = undefined;
  container = document.createElement('div'); root = createRoot(container);
});

afterEach(async () => { await act(() => root.unmount()); container.remove(); });

const desktop = (deviceId: string, extra = {}) => ({
  deviceId, name: deviceId, busy: false, isSelf: false,
  lastSeenAt: null, online: true, platform: 'darwin', remoteControlEnabled: true, ...extra,
});

it('hands the new-task screen eligible computers instead of an empty route and renders no text inputs', async () => {
  mock.readDevices.mockResolvedValue({
    devices: [
      desktop('first'), desktop('second'),
      desktop('disabled', { remoteControlEnabled: false }), desktop('phone', { platform: 'ios' }),
    ],
  });
  await act(async () => root.render(el(IncomingShareScreen)));
  expect(container.querySelector('input')).toBeNull();
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledWith('share-1', 'new', undefined);
  const route = mock.dismissTo.mock.calls[0]![0];
  expect(route.pathname).toBe('/sessions/new');
  const options = parseNewSessionDeviceOptions(route.params.deviceOptions);
  expect(options.map((option) => option.deviceId)).toEqual(['first', 'second']);
  expect(pickNewSessionDefaultDevice({
    deviceOptions: options,
    routeDevice: { deviceId: route.params.deviceId, name: route.params.deviceName },
    routeDeviceExplicit: false,
  })?.deviceId).toBe('first');
});

it('cycles online computers inline on the New Task row before navigating', async () => {
  mock.routes = [{ name: 'sessions/new' }, { name: 'incoming-share' }];
  mock.readDevices.mockResolvedValue({ devices: [desktop('mac-mini', { name: 'Mac Mini' }), desktop('macbook', { name: 'MacBook' })] });
  await act(async () => root.render(el(IncomingShareScreen)));
  const deviceChip = container.querySelector('[data-testid="incomingShare.newTaskDevice"]') as HTMLButtonElement;
  expect(deviceChip.textContent).toContain('Mac Mini');
  await act(() => deviceChip.click());
  expect(mock.select).not.toHaveBeenCalled();
  expect(deviceChip.textContent).toContain('MacBook');
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledExactlyOnceWith('share-1', 'new', { deviceId: 'macbook', name: 'MacBook' });
  expect(mock.dismissTo.mock.calls[0]![0].params).toMatchObject({ deviceId: 'macbook', deviceName: 'MacBook', deviceExplicit: '1' });
});

it('retains the share without navigating when no eligible computer can create a task', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('disabled', { remoteControlEnabled: false })] });
  await act(async () => root.render(el(IncomingShareScreen)));
  const button = container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  await act(() => button.click());
  expect(mock.select).not.toHaveBeenCalled();
  expect(mock.dismissTo).not.toHaveBeenCalled();
});

function remove(action = { type: 'GO_BACK' }) {
  let completed = false;
  mock.dispatch.mockImplementation(() => {
    completed = !mock.prevent;
  });
  mock.onRemove!({ data: { action }, repeat: () => { mock.prevent = false; mock.dispatch(action); } });
  return completed;
}

it.each(['new', 'task', 'companion', 'group'])('hands off a pending share to %s and completes the blocked removal once', async (target) => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  mock.invoke.mockResolvedValue([{ id: 'task-a', title: 'existing task', status: 'active' }]);
  mock.roster.items = [{
    key: 'companion',
    host: { deviceId: 'first', deviceName: 'first' },
    item: {
      ref: { collectionId: 'bots', kind: 'bot', id: 'bot-a' },
      display: { title: 'companion' },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'bot-task' } }],
    },
  }];
  mock.groups.items = [{
    key: 'group-1',
    host: { deviceId: '', deviceName: '' },
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'grp-1' },
      display: { title: 'Design Crew' },
      links: [],
    },
  }];
  let removed = false;
  mock.dismissTo.mockImplementation(() => { removed = remove({ type: 'DISMISS_TO' }); });
  await act(async () => root.render(el(IncomingShareScreen)));
  const button = target === 'new'
    ? container.querySelector('[data-testid="incomingShare.newTask"]')
    : target === 'group'
      ? container.querySelector('[data-testid="incomingShare.group..grp-1"]')
      : [...container.querySelectorAll('button')].find((btn) => (target === 'task'
        ? btn.textContent?.includes('existing task')
        : btn.getAttribute('aria-label') === 'companion, first'));
  await act(() => (button as HTMLButtonElement).click());
  expect(removed).toBe(true);
  expect(mock.dispatch).toHaveBeenCalledOnce();
  expect(mock.select).toHaveBeenCalledWith(
    'share-1',
    target === 'new'
      ? 'new'
      : target === 'task'
        ? JSON.stringify(['first', 'task-a'])
        : target === 'group'
          ? incomingShareGroupDestination('', 'grp-1')
          : JSON.stringify(['first', 'resource', 'bots', 'bot', 'bot-a']),
    undefined,
  );
  expect(mock.acknowledge).not.toHaveBeenCalled();
  await act(() => { expect(consumeIncomingShareBatch('share-1')).toBe(true); });
});

it.each([false, true])('leaves safely after cancellation and durably removes the share (native acknowledgement fails: %s)', async (failed) => {
  mock.readDevices.mockResolvedValue({ devices: [] });
  if (failed) mock.acknowledge.mockImplementationOnce(() => { throw new Error('INCOMING_SHARE_ACK_FAILED'); });
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => { expect(remove()).toBe(true); });
  expect(mock.dispatch).toHaveBeenCalledOnce();
  expect(mock.acknowledge).toHaveBeenCalledOnce();
  await act(() => { expect(consumeIncomingShareBatch('share-1')).toBe(false); });
});

it('disables offline companions, offline device groups, and omits cached tasks from offline computers', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('offline-mac', { online: false })] });
  mock.cachedSessions = [{ id: 'cached-task', deviceLinkDeviceId: 'offline-mac', title: 'Stale Cached Task', status: 'active' }];
  mock.roster.items = [{
    key: 'offline-bot',
    host: { deviceId: 'offline-mac', deviceName: 'Offline Mac' },
    item: {
      ref: { collectionId: 'bots', kind: 'bot', id: 'bot-off' },
      display: { title: 'Offline Bot' },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'bot-off-s' } }],
    },
  }];
  mock.groups.items = [{
    key: 'offline-group',
    host: { deviceId: 'offline-mac', deviceName: 'Offline Mac' },
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'grp-off' },
      display: { title: 'Offline Group' },
      links: [],
    },
  }];
  await act(async () => root.render(el(IncomingShareScreen)));
  const botButton = container.querySelector('[aria-label="Offline Bot, Offline Mac"]') as HTMLButtonElement;
  const groupButton = container.querySelector('[data-testid="incomingShare.group.offline-mac.grp-off"]') as HTMLButtonElement;
  expect(botButton.disabled).toBe(true);
  expect(groupButton.disabled).toBe(true);
  expect(container.textContent).not.toContain('Stale Cached Task');
  await act(() => botButton.click());
  await act(() => groupButton.click());
  expect(mock.select).not.toHaveBeenCalled();
  expect(mock.dismissTo).not.toHaveBeenCalled();
});

it('returns to an already-open new-task screen without overwriting its route params unless device was switched', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  mock.routes = [{ name: 'sessions/new' }, { name: 'incoming-share' }];
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledWith('share-1', 'new', undefined);
  expect(mock.dismissTo).toHaveBeenCalledExactlyOnceWith('/sessions/new');
});

it('forwards the params of the nearest new-task screen in the active stack', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first'), desktop('second')] });
  const existingParams = { deviceId: 'second', deviceName: 'second', workingDir: '/repo/current' };
  mock.routes = [
    { name: 'sessions/new', params: { deviceId: 'first', workingDir: '/repo/old' } },
    { name: 'sessions/new', params: existingParams },
    { name: 'incoming-share' },
    { name: 'sessions/new', params: { deviceId: 'preloaded' } },
  ];
  mock.routeIndex = 2;
  await act(async () => root.render(el(IncomingShareScreen)));
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledWith('share-1', 'new', undefined);
  expect(mock.dismissTo).toHaveBeenCalledExactlyOnceWith({
    pathname: '/sessions/new',
    params: existingParams,
  });
});

it('pins the handed-off batch and supports switching between multiple queued shares', async () => {
  const secondAck = vi.fn();
  stageIncomingShareBatch([{ value: 'https://example.invalid/second', shareType: 'url' } as any], secondAck, 'share-2');
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  let removed = false;
  mock.dismissTo.mockImplementation(() => { removed = remove({ type: 'DISMISS_TO' }); });
  await act(async () => root.render(el(IncomingShareScreen)));
  const queueButton = container.querySelector('[data-testid="incomingShare.queueSwitch"]') as HTMLButtonElement;
  expect(queueButton.textContent).toBe('1 / 2');
  expect(container.textContent).toContain('https://example.invalid/second');

  await act(() => queueButton.click());
  expect(queueButton.textContent).toBe('2 / 2');
  expect(container.textContent).toContain('https://example.invalid/shared');
  await act(() => queueButton.click());
  expect(queueButton.textContent).toBe('1 / 2');
  expect(mock.readPreferences).toHaveBeenCalledOnce();
  expect(mock.readDevices).toHaveBeenCalledOnce();
  expect(mock.invoke).toHaveBeenCalledOnce();

  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(removed).toBe(true);
  expect(mock.select).toHaveBeenCalledWith('share-2', 'new', undefined);
  expect(mock.acknowledge).not.toHaveBeenCalled();
  expect(secondAck).not.toHaveBeenCalled();
  await act(() => { expect(consumeIncomingShareBatch('share-1')).toBe(true); });
  await act(() => { expect(consumeIncomingShareBatch('share-2')).toBe(true); });
});

it('keeps the expanded preview and destinations in the same scrolling list', async () => {
  __resetIncomingShareForTest();
  const text = 'Long paragraph…\n\n'.repeat(30) + 'End of the share';
  stageIncomingShareBatch([{ value: text, shareType: 'text' } as any], vi.fn(), 'long-text');
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  await act(async () => root.render(el(IncomingShareScreen)));

  const list = container.querySelector('[data-testid="destination-list"]')!;
  const preview = list.querySelector<HTMLButtonElement>('[data-testid="incomingShare.previewText"]')!;
  await act(() => preview.click());
  expect(preview.textContent).toContain(text);
  expect(list.querySelector('[data-testid="incomingShare.newTask"]')).not.toBeNull();
});

it('shows distinct icons for plain text vs URLs and removes individual files from the preview strip', async () => {
  __resetIncomingShareForTest();
  const ack = vi.fn();
  stageIncomingShareBatch([{ value: 'Plain meeting notes without a link', shareType: 'text' } as any], ack, 'text-1');
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  await act(async () => root.render(el(IncomingShareScreen)));
  expect(container.querySelector('[data-testid="incomingShare.icon.text"]')).toBeTruthy();
  expect(container.querySelector('[data-testid="incomingShare.icon.url"]')).toBeNull();

  await act(() => { expect(discardIncomingShareBatch('text-1')).toBe(true); });
  const multiAck = vi.fn();
  await act(async () => {
    stageIncomingShareBatch([
      { value: 'file:///shared/a.jpg', contentUri: 'file:///shared/a.jpg', shareType: 'image', originalName: 'a.jpg' } as any,
      { value: 'file:///shared/b.jpg', contentUri: 'file:///shared/b.jpg', shareType: 'image', originalName: 'b.jpg' } as any,
    ], multiAck, 'multi-1');
  });
  expect(container.querySelectorAll('img')).toHaveLength(2);
  await act(() => (container.querySelector('[data-testid="incomingShare.removeItem.0"]') as HTMLButtonElement).click());
  expect(container.querySelectorAll('img')).toHaveLength(1);
  expect(multiAck).not.toHaveBeenCalled();
  await act(() => (container.querySelector('[data-testid="incomingShare.removeItem.0"]') as HTMLButtonElement).click());
  expect(multiAck).toHaveBeenCalledOnce();
  expect(mock.back).toHaveBeenCalledOnce();
});

it('sorts pinned tasks first, then awaiting and running tasks ahead of idle tasks', async () => {
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  mock.invoke.mockResolvedValue([
    { id: 'idle-new', title: 'Idle Newest', status: 'active', updatedAt: '2026-12-04T05:00:00Z' },
    { id: 'running-task', title: 'Running Task', status: 'active', updatedAt: '2026-12-04T02:00:00Z' },
    { id: 'awaiting-task', title: 'Awaiting Task', status: 'active', updatedAt: '2026-12-04T01:00:00Z' },
    { id: 'pinned-old', title: 'Pinned Old', status: 'active', pinnedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
  ]);
  mock.liveActivity = { 'awaiting-task': { phase: 'needs-interaction' } };
  mock.runningSessions = new Set(['running-task']);
  await act(async () => root.render(el(IncomingShareScreen)));
  const taskTitles = [...container.querySelectorAll('button')]
    .map((btn) => btn.textContent ?? '')
    .filter((text) => ['Pinned Old', 'Awaiting Task', 'Running Task', 'Idle Newest'].some((title) => text.includes(title)));
  expect(taskTitles.map((text) => text.match(/Pinned Old|Awaiting Task|Running Task|Idle Newest/)?.[0])).toEqual([
    'Pinned Old',
    'Awaiting Task',
    'Running Task',
    'Idle Newest',
  ]);
});

it('explicitly cancels via header action and dismisses without trapping even when native discard fails', async () => {
  mock.readDevices.mockResolvedValue({ devices: [] });
  mock.acknowledge.mockImplementationOnce(() => { throw new Error('INCOMING_SHARE_ACK_FAILED'); });
  await act(async () => root.render(el(IncomingShareScreen)));
  const cancelButton = container.querySelector('[data-testid="incomingShare.cancel"]') as HTMLButtonElement;
  expect(cancelButton).toBeTruthy();
  await act(() => cancelButton.click());
  expect(mock.back).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-testid="incomingShare.releaseError"]')).toBeNull();
  await act(() => { expect(consumeIncomingShareBatch('share-1')).toBe(false); });
});

it('ignores late Cancel taps during handoff without discarding the handed-off or next queued share', async () => {
  const acknowledge = vi.fn();
  const discard = vi.fn();
  stageIncomingShareBatch([{ value: 'https://example.invalid/handoff', shareType: 'url' } as any], acknowledge, 'handoff', discard);
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  await act(async () => root.render(el(IncomingShareScreen)));

  const cancelButton = container.querySelector<HTMLButtonElement>('[data-testid="incomingShare.cancel"]')!;
  mock.dismissTo.mockImplementation(() => cancelButton.click());
  await act(() => container.querySelector<HTMLButtonElement>('[data-testid="incomingShare.newTask"]')!.click());
  await act(() => cancelButton.click());
  expect(discard).not.toHaveBeenCalled();
  expect(acknowledge).not.toHaveBeenCalled();
  await act(() => { expect(consumeIncomingShareBatch('handoff')).toBe(true); });

  await act(() => cancelButton.click());
  expect(mock.acknowledge).not.toHaveBeenCalled();
  expect(mock.back).not.toHaveBeenCalled();
});

it('advances to the next queued share instead of stranding it when cancelling one of multiple queued shares', async () => {
  const secondAck = vi.fn();
  stageIncomingShareBatch([{ value: 'https://example.invalid/second', shareType: 'url' } as any], secondAck, 'share-2');
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  await act(async () => root.render(el(IncomingShareScreen)));

  const cancelButton = container.querySelector('[data-testid="incomingShare.cancel"]') as HTMLButtonElement;
  await act(() => cancelButton.click());
  expect(secondAck).toHaveBeenCalledOnce();
  expect(mock.acknowledge).not.toHaveBeenCalled();
  expect(mock.back).not.toHaveBeenCalled();
  expect(container.textContent).toContain('https://example.invalid/shared');

  await act(() => cancelButton.click());
  expect(mock.acknowledge).toHaveBeenCalledOnce();
  expect(mock.back).toHaveBeenCalledOnce();
});

const foldedUrlPicker: WindowGeometry = {
  width: 960, height: 650, insets: { left: 12, right: 8, top: 16, bottom: 24 },
  barEdge: 'none', regularWidth: true, regularHeight: true, reservedRegionsSupported: true,
  regions: [{ kind: 'division', x: 470, y: 0, width: 24, height: 650 }],
};

function shareInWindow(geometry: WindowGeometry) {
  return el(GeometryContext.Provider, { value: geometry }, el(IncomingShareScreen));
}

it('keeps the same URL chooser and device focus in the wider Android pane when the hinge changes', async () => {
  mock.platform = 'android';
  mock.routes = [{ name: 'sessions/new' }, { name: 'incoming-share' }];
  mock.readDevices.mockResolvedValue({ devices: [desktop('first'), desktop('second')] });
  const second = vi.fn();
  stageIncomingShareBatch([{
    value: 'https://example.invalid/next', shareType: 'url', contentUri: 'https://example.invalid/next', contentType: 'website',
    contentMimeType: null, originalName: null, contentSize: null,
  }], second, 'share-2');
  document.body.appendChild(container);
  await act(async () => root.render(shareInWindow({ ...foldedUrlPicker, regions: [] })));
  const safe = container.querySelector('[data-testid="incomingShare.safeArea"]')!;
  const list = container.querySelector('[data-testid="destination-list"]');
  const chip = container.querySelector('[data-testid="incomingShare.newTaskDevice"]') as HTMLButtonElement;
  const cancel = container.querySelector('[data-testid="incomingShare.cancel"]') as HTMLButtonElement;
  expect(safe.getAttribute('data-padding-left')).toBeNull();
  expect(container.textContent).toContain('https://example.invalid/next');
  expect(chip.textContent).toContain('first');
  await act(() => { chip.click(); chip.focus(); });
  expect(chip.textContent).toContain('second');
  await act(async () => root.render(shareInWindow(foldedUrlPicker)));
  expect(safe.getAttribute('data-padding-left')).toBe('482');
  expect(safe.getAttribute('data-padding-right')).toBe('0');
  expect(container.querySelector('[data-testid="destination-list"]')).toBe(list);
  expect(container.querySelector('[data-testid="incomingShare.cancel"]')).toBe(cancel);
  expect(document.activeElement).toBe(chip);
  expect(chip.textContent).toContain('second');
  await act(async () => root.render(shareInWindow({ ...foldedUrlPicker, height: 250, regularHeight: false,
    regions: [{ kind: 'division', x: 610, y: 0, width: 24, height: 250 }],
  })));
  expect(safe.getAttribute('data-padding-left')).toBe('0');
  expect(safe.getAttribute('data-padding-right')).toBe('342');
  expect(document.activeElement).toBe(chip);
  expect(mock.select).not.toHaveBeenCalled();
  expect(mock.acknowledge).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  await act(() => (container.querySelector('[data-testid="incomingShare.queueSwitch"]') as HTMLButtonElement).click());
  expect(container.textContent).toContain('https://example.invalid/shared');
  await act(() => (container.querySelector('[data-testid="incomingShare.newTask"]') as HTMLButtonElement).click());
  expect(mock.select).toHaveBeenCalledExactlyOnceWith('share-1', 'new', { deviceId: 'second', name: 'second' });
  expect(mock.dismissTo.mock.calls[0]![0]).toMatchObject({
    pathname: '/sessions/new', params: { deviceId: 'second', deviceExplicit: '1' },
  });
});

it('keeps Android Cancel reachable on a zero-width separating crease without double-counting safe insets', async () => {
  mock.platform = 'android';
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  await act(async () => root.render(shareInWindow({ ...foldedUrlPicker,
    regions: [{ kind: 'division', x: 440, y: 0, width: 0, height: 650 }],
  })));
  const safe = container.querySelector('[data-testid="incomingShare.safeArea"]')!;
  expect(safe.getAttribute('data-padding-left')).toBe('428');
  expect(safe.getAttribute('data-padding-right')).toBe('0');
  await act(() => (container.querySelector('[data-testid="incomingShare.cancel"]') as HTMLButtonElement).click());
  expect(mock.select).not.toHaveBeenCalled();
  expect(mock.back).toHaveBeenCalledOnce();
});

it.each([
  { platform: 'android', geometry: { ...foldedUrlPicker, width: 390, regularWidth: false, regions: [] } },
  { platform: 'android', geometry: { ...foldedUrlPicker, regions: [{ kind: 'division' as const, x: 0, y: 310, width: 960, height: 22 }] } },
  { platform: 'ios', geometry: foldedUrlPicker },
])('preserves the original chooser layout outside a vertical Android division ($platform)', async ({ platform, geometry }) => {
  mock.platform = platform;
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  await act(async () => root.render(shareInWindow(geometry)));
  const safe = container.querySelector('[data-testid="incomingShare.safeArea"]')!;
  expect(safe.getAttribute('data-padding-left')).toBeNull();
  expect(safe.getAttribute('data-padding-right')).toBeNull();
});
