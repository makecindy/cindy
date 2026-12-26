// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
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
  platform: 'ios' as 'ios' | 'android',
  snapshot: null as string | null,
  clearSnapshot: vi.fn(),
  discardSnapshot: vi.fn(),
  shareContainer: 'file:///synthetic' as string | null,
  deleteCopy: vi.fn<(uri: string) => Promise<void>>(),
  shareStorage: new Map<string, string>(),
  sharedCopies: new Map<string, string>(),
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
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: any) => el('div', null, children) }));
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
vi.mock('expo-file-system/legacy', () => ({
  deleteAsync: async (uri: string) => {
    await mock.deleteCopy(uri);
    mock.sharedCopies.delete(uri);
  },
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({
    getShareContainerUri: () => mock.shareContainer,
    readSnapshot: () => mock.snapshot,
    readSnapshotAsync: async () => mock.snapshot,
    clearSnapshot: (raw: string) => mock.clearSnapshot(raw),
    clearSnapshotAsync: (raw: string) => mock.clearSnapshot(raw),
    discardSnapshot: (raw: string) => mock.discardSnapshot(raw),
  }),
}));
vi.mock('expo-file-system', () => {
  class Directory {
    constructor(readonly uri: string) {}
    get name() { return this.uri.split('/').at(-1)!; }
    list() {
      const file = mock.sharedCopies.get(this.uri);
      if (file) return [{ uri: file, name: file.split('/').at(-1)! }];
      return [...mock.sharedCopies.keys()]
        .filter((directory) => directory.slice(0, directory.lastIndexOf('/')) === this.uri)
        .map((directory) => new Directory(directory));
    }
  }
  return { Directory };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => mock.shareStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => { mock.shareStorage.set(key, value); },
  },
}));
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
  hydrateIncomingShareLedger,
  incomingShareGroupDestination,
  receiveIncomingShare,
  stageIncomingShareBatch,
} from '@/session/incomingShare';
import * as nativeIncomingShare from '@/session/incomingShareNative';
import IncomingShareScreen from '../../app/incoming-share';
import { parseNewSessionDeviceOptions, pickNewSessionDefaultDevice } from '@/session/newSession';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mock.dismissTo.mockReset();
  mock.back.mockReset();
  mock.canGoBack.mockReset().mockReturnValue(true);
  mock.replace.mockReset();
  mock.routes = [];
  mock.routeIndex = undefined;
  mock.cachedSessions = [];
  mock.liveActivity = {};
  mock.platform = 'ios';
  mock.snapshot = null;
  mock.shareContainer = 'file:///synthetic';
  mock.shareStorage.clear();
  mock.sharedCopies.clear();
  mock.deleteCopy.mockReset().mockResolvedValue(undefined);
  mock.clearSnapshot.mockReset().mockImplementation((raw: string) => {
    if (mock.snapshot !== raw) return false;
    mock.snapshot = null;
    return true;
  });
  mock.discardSnapshot.mockReset().mockImplementation((raw: string) => {
    if (mock.snapshot !== raw) return false;
    mock.snapshot = null;
    return true;
  });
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

afterEach(async () => { await act(() => root.unmount()); });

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

const firstShareDirectory = 'file:///synthetic/cindy-share-12345678-1234-1234-1234-123456789abc';
const secondShareDirectory = 'file:///synthetic/cindy-share-22345678-1234-1234-1234-123456789abc';
const sharedFiles = [
  { type: 'file', value: firstShareDirectory + '/first.pdf', mimeType: 'application/pdf' },
  { type: 'file', value: secondShareDirectory + '/second.pdf', mimeType: 'application/pdf' },
];
const removeSharedItem = (index: number) =>
  container.querySelector<HTMLButtonElement>(`[data-testid="incomingShare.removeItem.${index}"]`)!;
const releaseError = () => container.querySelector('[data-testid="incomingShare.releaseError"]');
const newTaskButton = () => container.querySelector<HTMLButtonElement>('[data-testid="incomingShare.newTask"]')!;

async function openPersistedShare(platform: 'android' | 'ios' = 'android') {
  mock.platform = platform;
  mock.readDevices.mockResolvedValue({ devices: [desktop('first')] });
  __resetIncomingShareForTest();
  mock.sharedCopies.set(firstShareDirectory, sharedFiles[0]!.value);
  mock.sharedCopies.set(secondShareDirectory, sharedFiles[1]!.value);
  const snapshot = JSON.stringify({ version: 1, id: 'persisted-two-files', createdAt: Date.now(), payloads: sharedFiles });
  mock.snapshot = snapshot;
  await act(async () => {
    await hydrateIncomingShareLedger();
    await receiveIncomingShare(nativeIncomingShare);
    root.render(el(IncomingShareScreen));
  });
  expect(container.textContent).toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  return snapshot;
}

async function reopenPersistedShare() {
  await act(async () => root.unmount());
  __resetIncomingShareForTest();
  root = createRoot(container);
  await act(async () => {
    await hydrateIncomingShareLedger();
    await receiveIncomingShare(nativeIncomingShare);
    root.render(el(IncomingShareScreen));
  });
}

it('keeps both Android files on transient removal failure, then retains only the remaining copy after retry and reopen', async () => {
  const snapshot = await openPersistedShare();
  mock.deleteCopy.mockRejectedValueOnce(new Error('fixture filesystem busy'));
  await act(async () => {
    removeSharedItem(0).click();
    await vi.waitFor(() => expect(mock.deleteCopy).toHaveBeenCalledWith(firstShareDirectory));
  });
  expect(releaseError()?.textContent).toBe('composer.attachments.tryAgain');
  expect(container.textContent).toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  expect(mock.snapshot).toBe(snapshot);
  expect(mock.clearSnapshot).not.toHaveBeenCalled();
  expect(mock.discardSnapshot).not.toHaveBeenCalled();
  expect(mock.back).not.toHaveBeenCalled();

  await reopenPersistedShare();
  expect(container.textContent).toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  await act(async () => {
    removeSharedItem(0).click();
    await vi.waitFor(() => expect(mock.sharedCopies.has(firstShareDirectory)).toBe(false));
  });
  expect(releaseError()).toBeNull();
  expect(container.textContent).not.toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  expect(mock.snapshot).toBe(snapshot);
  expect(mock.clearSnapshot).not.toHaveBeenCalled();
  expect(mock.discardSnapshot).not.toHaveBeenCalled();

  await reopenPersistedShare();
  expect(container.textContent).not.toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  expect(mock.snapshot).toBe(snapshot);
});

it('blocks a repeated Android remove and destination handoff until the shared copy is gone', async () => {
  const snapshot = await openPersistedShare();
  let complete!: () => void;
  mock.deleteCopy.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  await act(async () => {
    removeSharedItem(0).click();
    removeSharedItem(1).click();
    newTaskButton().click();
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
  });
  expect(mock.deleteCopy).toHaveBeenCalledExactlyOnceWith(firstShareDirectory);
  expect(removeSharedItem(0).disabled).toBe(true);
  expect(removeSharedItem(1).disabled).toBe(true);
  expect(mock.dismissTo).not.toHaveBeenCalled();
  expect(mock.clearSnapshot).not.toHaveBeenCalled();
  expect(newTaskButton().disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('[data-testid="incomingShare.cancel"]')?.disabled).toBe(false);
  expect(container.textContent).toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');

  await act(async () => { complete(); });
  expect(container.textContent).not.toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  expect(removeSharedItem(0).disabled).toBe(false);
  expect(newTaskButton().disabled).toBe(false);
  await act(() => newTaskButton().click());
  expect(mock.select).toHaveBeenCalledExactlyOnceWith('persisted-two-files', 'new', undefined);
  expect(mock.dismissTo).toHaveBeenCalledOnce();
  await act(() => { expect(consumeIncomingShareBatch('persisted-two-files')).toBe(true); });
  expect(mock.clearSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
});

it('allows explicit Android Back while a partial cleanup is pending without touching the next queued share', async () => {
  const snapshot = await openPersistedShare();
  let fail!: () => void;
  mock.deleteCopy.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
    fail = () => reject(new Error('fixture filesystem busy'));
  }));
  await act(() => {
    stageIncomingShareBatch([{ value: 'https://example.invalid/next', shareType: 'url' } as any], mock.acknowledge, 'next-share');
  });
  expect(container.textContent).toContain('https://example.invalid/next');
  await act(() => container.querySelector<HTMLButtonElement>('[data-testid="incomingShare.queueSwitch"]')!.click());
  expect(container.textContent).toContain('first.pdf');
  await act(async () => {
    removeSharedItem(0).click();
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
  });
  expect(mock.prevent).toBe(true);
  const repeat = vi.fn();
  await act(() => mock.onRemove!({ data: { action: { type: 'GO_BACK' } }, repeat }));
  expect(repeat).toHaveBeenCalledOnce();
  expect(mock.discardSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
  await act(async () => { fail(); });
  expect(releaseError()).toBeNull();
  expect(container.textContent).toContain('https://example.invalid/next');
  expect(mock.acknowledge).not.toHaveBeenCalled();
  expect(mock.clearSnapshot).not.toHaveBeenCalled();
});

it('keeps pending Android removals attached to their respective queued shares', async () => {
  await openPersistedShare();
  const thirdDirectory = 'file:///synthetic/cindy-share-32345678-1234-1234-1234-123456789abc';
  const fourthDirectory = 'file:///synthetic/cindy-share-42345678-1234-1234-1234-123456789abc';
  const otherFiles = [
    { type: 'file', value: thirdDirectory + '/third.pdf', mimeType: 'application/pdf' },
    { type: 'file', value: fourthDirectory + '/fourth.pdf', mimeType: 'application/pdf' },
  ];
  let completeFirst!: () => void;
  let completeOther!: () => void;
  mock.deleteCopy
    .mockImplementationOnce(() => new Promise<void>((resolve) => { completeFirst = resolve; }))
    .mockImplementationOnce(() => new Promise<void>((resolve) => { completeOther = resolve; }));
  const switchQueued = () => container.querySelector<HTMLButtonElement>('[data-testid="incomingShare.queueSwitch"]')!.click();
  await act(async () => {
    removeSharedItem(0).click();
    await vi.waitFor(() => expect(completeFirst).toBeTypeOf('function'));
  });

  mock.sharedCopies.set(thirdDirectory, otherFiles[0]!.value);
  mock.sharedCopies.set(fourthDirectory, otherFiles[1]!.value);
  const snapshot = JSON.stringify({ version: 1, id: 'next-persisted-share', createdAt: Date.now(), payloads: otherFiles });
  mock.snapshot = snapshot;
  await act(async () => { await receiveIncomingShare(nativeIncomingShare); });
  expect(container.textContent).toContain('third.pdf');
  await act(async () => {
    removeSharedItem(0).click();
    await vi.waitFor(() => expect(completeOther).toBeTypeOf('function'));
  });

  await act(() => switchQueued());
  expect(container.textContent).toContain('first.pdf');
  expect(removeSharedItem(0).disabled).toBe(true);
  await act(() => newTaskButton().click());
  expect(releaseError()).toBeNull();
  expect(mock.dismissTo).not.toHaveBeenCalled();
  await act(async () => { completeFirst(); });
  expect(container.textContent).not.toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  expect(removeSharedItem(0).disabled).toBe(false);

  await act(() => switchQueued());
  expect(container.textContent).toContain('third.pdf');
  expect(removeSharedItem(0).disabled).toBe(true);
  await act(async () => { completeOther(); });
  expect(container.textContent).not.toContain('third.pdf');
  expect(container.textContent).toContain('fourth.pdf');
  expect(mock.deleteCopy.mock.calls).toEqual([[firstShareDirectory], [thirdDirectory]]);
  expect(mock.snapshot).toBe(snapshot);
  expect(mock.clearSnapshot).not.toHaveBeenCalled();
  expect(mock.discardSnapshot).not.toHaveBeenCalled();
});

it('keeps the existing immediate staged removal on iOS while best-effort copy cleanup is pending', async () => {
  await openPersistedShare('ios');
  let complete!: () => void;
  mock.deleteCopy.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  await act(async () => {
    removeSharedItem(0).click();
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
  });
  expect(container.textContent).not.toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  expect(removeSharedItem(0).disabled).toBe(false);
  expect(mock.clearSnapshot).not.toHaveBeenCalled();
  await act(async () => { complete(); });
});

it.each([null, 'file:///previous-app-intake'])('keeps Android attachments when the managed intake container is %s', async (containerUri) => {
  const snapshot = await openPersistedShare();
  mock.shareContainer = containerUri;
  await act(async () => { removeSharedItem(0).click(); });
  expect(releaseError()?.textContent).toBe('composer.attachments.tryAgain');
  expect(container.textContent).toContain('first.pdf');
  expect(container.textContent).toContain('second.pdf');
  expect(mock.deleteCopy).not.toHaveBeenCalled();
  expect(mock.snapshot).toBe(snapshot);
});
