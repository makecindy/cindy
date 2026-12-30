// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_RESOURCE_CHANGED_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL,
  sharedTaskHostPeer,
} from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { __resetGhostCardActionsForTest } from '../ghostCardActions';
import { __resetGhostCardStoreForTest } from '../ghostCardStore';
import { TaskShortcutButton } from '../TaskShortcutButton';
import { __resetInstalledGhostsStoreForTest } from '../useInstalledGhosts';
import { useLocalTaskShortcuts } from '../useLocalTaskShortcuts';
import { __resetRemoteTaskShortcutsForTest, useRemoteTaskShortcuts } from '../useRemoteTaskShortcuts';

const mocks = vi.hoisted(() => ({
  devices: [] as { deviceId: string; online: boolean; controlEnabled: boolean; remoteControlEnabled: boolean }[],
  open: vi.fn().mockResolvedValue('opened'),
  current: vi.fn(() => true),
  error: vi.fn(),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => mocks.devices }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: mocks.current }));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({ openPluginPreviewInSidebar: mocks.open }));
vi.mock('@/lib/toast', () => ({ toast: { info: vi.fn(), error: mocks.error } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: React.PropsWithChildren) => children }));

function Header({ device = 'mac', task = 'game' }: { device?: string | null; task?: string | null }) {
  const shortcuts = useRemoteTaskShortcuts(device, task);
  return shortcuts ? <TaskShortcutButton shortcuts={shortcuts} /> : null;
}

const card = (id = 'one', title = 'Orbit', extra = {}) => ({
  id, primitive: 'plugin-card-actions',
  data: { pluginId: 'studio', revision: 'revision-' + id, items: [
    { id: 'play', label: 'Play', disabled: false, taskShortcut: { icon: 'gamepad', title }, ...extra },
  ] },
});
const resource = (blocks = [card()], id = 'game') => ({
  ref: { collectionId: 'plugin-results', kind: 'card', id }, blocks,
});
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function stub() {
  const listeners = new Set<(push: unknown) => void>();
  let reopen: (event: { deviceId: string }) => void = () => {};
  let presence: (event: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string }) => void = () => {};
  const get = vi.fn<() => Promise<unknown>>().mockResolvedValue(resource());
  const interaction = vi.fn().mockResolvedValue({ result: { pageId: 'page' } });
  const openRemotePreview = vi.fn().mockResolvedValue({ ok: true, url: 'http://127.0.0.1:9900/view/' });
  const click = vi.fn().mockResolvedValue({ effects: [] });
  const invoke = vi.fn(async (device: string, channel: string, args: unknown[]) => {
    const [req] = args as [{ query?: string; actionId?: string }];
    if (channel === REMOTE_RESOURCE_GET_CHANNEL)
      return req.query === 'task-shortcuts' ? get() : { display: { title: 'Studio' } };
    if (channel !== REMOTE_RESOURCE_INVOKE_CHANNEL) throw new Error(channel);
    if (req.actionId === 'open-interaction') return interaction();
    if (req.actionId === 'play') return click(device, req);
    if (req.actionId === 'poll') return { result: { events: [], intents: [
      { kind: 'preview', id: 'preview', url: 'http://127.0.0.1:8787/game', ghostName: 'Studio' },
    ] } };
    return { effects: [] };
  });
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      invoke,
      onRemotePush(fn: (event: unknown) => void) { listeners.add(fn); return () => listeners.delete(fn); },
      onPeerLinkReopened(fn: typeof reopen) { reopen = fn; return () => { reopen = () => {}; }; },
      onPresenceChanged(fn: typeof presence) { presence = fn; return () => { presence = () => {}; }; },
    },
    ghosts: { openRemotePreview },
    onWindowHiddenChange: () => () => {},
  });
  return {
    get, interaction, openRemotePreview, click, invoke,
    reopen: (deviceId = 'mac') => reopen({ deviceId }),
    presence: (event: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string }) => presence(event),
    push(task = 'game', deviceId = 'mac') {
      const ref = { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify([task, 'one']) };
      for (const fn of listeners) fn({ deviceId, channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
        payload: { collectionId: 'plugin-results', resourceRefs: [ref] } });
    },
  };
}

describe('remote task shortcuts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setDataOwnerGeneration('account', 1);
    mocks.devices = [{ deviceId: 'mac', online: true, controlEnabled: true, remoteControlEnabled: true }];
  });
  afterEach(() => {
    cleanup();
    __resetRemoteTaskShortcutsForTest();
    __resetGhostCardActionsForTest();
    __resetGhostCardStoreForTest();
    revokedDevicesStore.clearAll();
    setDataOwnerGeneration(null);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('opens a game through the originating card and sidebar without showing the card or installing a local plugin', async () => {
    const host = stub();
    render(<Header />);
    await tick();
    const button = screen.getByRole('button', { name: 'Play · Orbit' });
    expect(button.querySelector('svg[class*="gamepad"]')).not.toBeNull();
    expect(host.click).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(button);
    await tick(1500);
    expect(host.click).toHaveBeenCalledTimes(1);
    expect(host.click).toHaveBeenCalledWith('mac', expect.objectContaining({
      resourceRef: { collectionId: 'plugin-results', kind: 'card', id: '["game","one"]' },
      actionId: 'play', input: { pageId: 'page', revision: 'revision-one' },
    }));
    expect(host.openRemotePreview).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'mac', pluginId: 'studio', pageId: 'page', intentId: 'preview',
    }));
    expect(mocks.open).toHaveBeenCalledWith('game', 'http://127.0.0.1:9900/view/',
      expect.objectContaining({ remoteCard: 'relay' }), expect.anything());
  });

  it('coalesces changes from this task only, removes stopped previews and reloads on reconnect', async () => {
    const host = stub();
    host.get.mockResolvedValueOnce(resource([]));
    render(<Header />);
    await tick();
    host.push('another');
    host.push('game', 'other-mac');
    mocks.current.mockReturnValue(false);
    host.push();
    mocks.current.mockReturnValue(true);
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(1);
    host.push();
    host.push();
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Play · Orbit' })).toBeTruthy();
    host.get.mockResolvedValueOnce(resource([]));
    host.push();
    await tick(200);
    expect(screen.queryByRole('button')).toBeNull();
    host.reopen();
    await tick(200);
    expect(screen.getByRole('button')).toBeTruthy();
    act(() => revokedDevicesStore.markRevoked('mac'));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('stops probing a legacy peer on pushes and window shows until the link reopens', async () => {
    const host = stub();
    host.get.mockRejectedValue(new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] Card does not exist"));
    render(<Header />);
    await tick();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      for (let i = 0; i < 2; i++) {
        host.push();
        await tick(200);
        visibility.mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        visibility.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await tick(200);
      }
    } finally {
      visibility.mockRestore();
    }
    expect(host.get).toHaveBeenCalledTimes(1);
    host.get.mockResolvedValue(resource());
    host.reopen();
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button')).toBeTruthy();
    host.push();
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(3);
  });

  it('drops a late refusal from the previous link and retries task-specific failures', async () => {
    const host = stub();
    const old = Promise.withResolvers<unknown>();
    host.get.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('[NOT_FOUND] Task unavailable'));
    render(<Header />);
    host.reopen();
    old.reject(new Error('[NOT_FOUND] Card does not exist'));
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(2);
    host.push();
    await tick(200);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('absorbs in-flight changes on a missing capability and probes on demand after expiry', async () => {
    const host = stub();
    host.get.mockRejectedValueOnce(new Error('[NOT_FOUND] Task shortcuts unavailable'));
    render(<Header />);
    host.push();
    await tick(5 * 60_000);
    expect(host.get).toHaveBeenCalledTimes(1);
    host.push();
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('reuses peer-level negative cooldown across task switches on a legacy peer until link reopen, version upgrade, or TTL expiry', async () => {
    const host = stub();
    host.get.mockRejectedValue(new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] Card does not exist"));
    const view = render(<Header task="task-a" />);
    await tick();
    host.presence({ deviceId: 'mac', online: true, remoteControlEnabled: true, appVersion: '0.1.194' });
    view.rerender(<Header task="task-b" />);
    await tick();
    host.presence({ deviceId: 'mac', online: true, remoteControlEnabled: true, appVersion: '0.1.194' });
    view.rerender(<Header task="task-a" />);
    await tick();
    await tick(5 * 60_000 - 1);
    view.rerender(<Header task="task-c" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(1);

    await tick(1);
    view.rerender(<Header task="task-d" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(2);

    host.get.mockResolvedValueOnce(resource([card()], 'task-b'));
    view.rerender(<Header device={null} task={null} />);
    host.reopen('mac');
    view.rerender(<Header device="mac" task="task-b" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button')).toBeTruthy();

    host.get.mockRejectedValueOnce(new Error('[NOT_FOUND] Task shortcuts unavailable'));
    view.rerender(<Header task="task-e" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(4);
    view.rerender(<Header task="task-f" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(4);
    host.get.mockResolvedValueOnce(resource([card()], 'task-f'));
    host.presence({ deviceId: 'mac', online: true, remoteControlEnabled: true, appVersion: '0.1.197' });
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(5);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('prevents a late legacy refusal from an older link epoch from poisoning subsequent tasks on the reopened link', async () => {
    const host = stub();
    const old = Promise.withResolvers<unknown>();
    host.get.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(resource([], 'task-a'))
      .mockResolvedValueOnce(resource([card()], 'task-b'));
    const view = render(<Header task="task-a" />);
    host.reopen('mac');
    old.reject(new Error('[NOT_FOUND] Card does not exist'));
    await tick(200);
    expect(host.get).toHaveBeenCalledTimes(2);
    view.rerender(<Header task="task-b" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('does not let a late refusal from a switched-away task override a newer success on the same peer', async () => {
    const host = stub();
    const late = Promise.withResolvers<unknown>();
    host.get.mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(resource([card()], 'task-b'))
      .mockResolvedValueOnce(resource([card()], 'task-c'));
    const view = render(<Header task="task-a" />);
    view.rerender(<Header task="task-b" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(2);
    late.reject(new Error('[NOT_FOUND] Card does not exist'));
    await tick();
    view.rerender(<Header task="task-c" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('clears peer shortcut cooldown on account switch and blocks late refusals from the previous account', async () => {
    const host = stub();
    host.get.mockRejectedValueOnce(new Error('[NOT_FOUND] Card does not exist'))
      .mockResolvedValueOnce(resource([card()], 'task-a'));
    const view = render(<Header task="task-a" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(1);
    act(() => setDataOwnerGeneration('account-2', 2));
    await tick();
    expect(host.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button')).toBeTruthy();

    const stale = Promise.withResolvers<unknown>();
    host.get.mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(resource([], 'task-b'))
      .mockResolvedValueOnce(resource([card()], 'task-c'));
    view.rerender(<Header task="task-b" />);
    act(() => setDataOwnerGeneration('account-3', 3));
    stale.reject(new Error('[NOT_FOUND] Card does not exist'));
    await tick();
    view.rerender(<Header task="task-c" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(5);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('does not cache task-specific unavailability or transient errors across tasks on the same peer', async () => {
    const host = stub();
    host.get.mockRejectedValueOnce(new Error('[NOT_FOUND] Task unavailable'))
      .mockRejectedValueOnce(new Error('[TIMEOUT] remote call timed out'))
      .mockResolvedValueOnce(resource([card()], 'task-c'));
    const view = render(<Header task="task-a" />);
    await tick();
    view.rerender(<Header task="task-b" />);
    await tick();
    view.rerender(<Header task="task-c" />);
    await tick();
    expect(host.get).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button')).toBeTruthy();
  });

  it('never sends a pending click after a task switch and rejects a stale result after an account change', async () => {
    const host = stub();
    const page = Promise.withResolvers<unknown>();
    host.interaction.mockReturnValueOnce(page.promise);
    const view = render(<Header />);
    await tick();
    fireEvent.click(screen.getByRole('button'));
    await tick();
    const old = Promise.withResolvers<unknown>();
    host.get.mockReturnValueOnce(old.promise);
    view.rerender(<Header task="other" />);
    expect(screen.queryByRole('button')).toBeNull();
    page.resolve({ result: { pageId: 'gone' } });
    act(() => setDataOwnerGeneration('new-account', 2));
    old.resolve(resource([card()], 'other'));
    await tick();
    expect(screen.queryByRole('button')).toBeNull();
    expect(host.click).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('ignores ineligible buttons, multiple actions, mismatched results and unsupported hosts', async () => {
    const host = stub();
    const extras = [{ disabled: true }, { prompt: '' }, { url: 'https://example.org/' },
      { toggle: {} }, { submit: true }, { taskShortcut: { icon: 'unknown' } }, { id: 'not valid' }];
    const multi = card('many');
    multi.data.items.push(card().data.items[0]);
    host.get.mockResolvedValueOnce(resource([...extras.map((extra, i) => card(String(i), 'Orbit', extra)), multi]))
      .mockResolvedValueOnce(resource([card()], 'other'))
      .mockRejectedValueOnce(new Error('unsupported'));
    render(<Header />);
    await tick();
    for (let i = 0; i < 2; i++) {
      expect(screen.queryByRole('button')).toBeNull();
      host.reopen();
      await tick(200);
    }
    expect(screen.queryByRole('button')).toBeNull();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('does not query local, shared, disconnected or inaccessible sessions', async () => {
    const host = stub();
    const peer = sharedTaskHostPeer('task', 'guest');
    mocks.devices.push({ ...mocks.devices[0], deviceId: peer });
    const view = render(<Header device={null} />);
    view.rerender(<Header device={peer} />);
    view.rerender(<Header task={null} />);
    mocks.devices[0].online = false;
    view.rerender(<Header />);
    mocks.devices[0].online = true;
    mocks.devices[0].remoteControlEnabled = false;
    view.rerender(<Header />);
    await tick();
    expect(host.invoke).not.toHaveBeenCalled();
  });

  it('keeps a task busy while a refresh removes and restores its button', async () => {
    const host = stub();
    const page = Promise.withResolvers<unknown>();
    host.interaction.mockReturnValueOnce(page.promise);
    render(<Header />);
    await tick();
    fireEvent.click(screen.getByRole('button'));
    await tick();
    host.get.mockResolvedValueOnce(resource([]));
    host.push();
    await tick(200);
    expect(screen.queryByRole('button')).toBeNull();
    host.push();
    await tick(200);
    const restored = screen.getByRole<HTMLButtonElement>('button');
    expect(restored.disabled).toBe(true);
    fireEvent.click(restored);
    page.resolve({ result: { pageId: 'page' } });
    await tick();
    expect(host.click).toHaveBeenCalledTimes(1);
    expect(restored.disabled).toBe(false);
  });

  it.each([2, 16])('dispatches only the last selected revision in a menu of %i games', async count => {
    const host = stub();
    const middle = Array.from({ length: count - 2 }, (_, i) => card(`extra-${i}`, `Game ${i}`));
    host.get.mockResolvedValue(resource([card(), ...middle, card('two', 'Rally')]));
    render(<Header />);
    await tick();
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    await tick(20);
    expect(host.click).not.toHaveBeenCalled();
    expect(screen.getAllByRole('menuitem')).toHaveLength(count);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Play · Rally' }));
    await tick();
    expect(host.click).toHaveBeenCalledTimes(1);
    expect(host.click).toHaveBeenCalledWith('mac', expect.objectContaining({
      input: { pageId: 'page', revision: 'revision-two' },
      resourceRef: expect.objectContaining({ id: '["game","two"]' }),
    }));
  });
});

function LocalHeader({ task = 'game' }: { task?: string | null }) {
  const shortcuts = useLocalTaskShortcuts(task);
  return shortcuts ? <TaskShortcutButton shortcuts={shortcuts} /> : null;
}

const previewHtml = (title = 'Orbit') =>
  `<div>Local preview<button data-ghost-action="play" data-ghost-task-shortcut="gamepad" data-ghost-task-shortcut-title="${title}" ` +
  'aria-label="Play" data-ghost-pending-label="Opening">Play</button><button data-ghost-action="stop">Stop</button></div>';
const stoppedHtml = '<div>Local preview stopped</div>';
const localCard = (callId = 'one', html = previewHtml(), ghostId = 'studio', updatedAt?: number) =>
  ({ callId, ghostId, html, height: 100, v: 2, updatedAt });
const plugin = (id = 'studio', extra = {}) => ({
  manifest: { id, name: id, card: {} }, enabled: true, approval: { state: 'approved' }, dir: '/' + id, ...extra,
});

function stubLocal(cards: Record<string, ReturnType<typeof localCard>[]> = { game: [localCard()] }, installed: unknown[] = [plugin()]) {
  let update: (push: unknown) => void = () => {};
  let pending: (push: unknown) => void = () => {};
  let changed: (push: unknown) => void = () => {};
  const listCardsBySession = vi.fn(async (id: string) => ({ cards: cards[id] ?? [] }));
  const dispatchCardAction = vi.fn<(...args: unknown[]) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true });
  const getCardPendingSnapshot = vi.fn<() => Promise<Record<string, unknown>>>().mockResolvedValue({});
  const invoke = vi.fn();
  vi.stubGlobal('electronAPI', {
    deviceLink: { invoke },
    ghosts: {
      listSync: () => ({ ghosts: installed }),
      onChanged(fn: typeof changed) { changed = fn; return () => {}; },
      onCardUpdated(fn: typeof update) { update = fn; return () => {}; },
      onCardPending(fn: typeof pending) { pending = fn; return () => {}; },
      listCardsBySession, dispatchCardAction, getCardPendingSnapshot,
    },
    onWindowHiddenChange: () => () => {},
  });
  return {
    listCardsBySession, dispatchCardAction, getCardPendingSnapshot, invoke,
    update: (callId: string, html: string, sessionId = 'game', ghostId = 'studio', updatedAt?: number) =>
      act(() => update({ callId, sessionId, ghostId, toolUseId: null, html, animatedHtml: null, height: 100, updatedAt })),
    pending: (callId: string, view: unknown) => act(() => pending({ callId, pending: view })),
    plugins: (next: unknown[]) => act(() => changed({ ghosts: next })),
  };
}

describe('local task shortcuts', () => {
  beforeEach(() => {
    __resetInstalledGhostsStoreForTest();
    __resetGhostCardStoreForTest();
    setDataOwnerGeneration('account', 1);
  });
  afterEach(() => {
    cleanup();
    __resetGhostCardActionsForTest();
    __resetGhostCardStoreForTest();
    __resetInstalledGhostsStoreForTest();
    setDataOwnerGeneration(null);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('opens the game through its own card on this computer without using a device link', async () => {
    const host = stubLocal();
    render(<LocalHeader />);
    const button = await screen.findByRole('button', { name: 'Play · Orbit' });
    expect(button.querySelector('svg[class*="gamepad"]')).not.toBeNull();
    expect(host.dispatchCardAction).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(host.dispatchCardAction.mock.calls).toEqual([['one', 'play']]);
    expect(host.invoke).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('follows previews starting, stopping and moving between tasks', async () => {
    const host = stubLocal({ game: [], another: [localCard('saved', previewHtml('Rally'))] });
    const view = render(<LocalHeader />);
    await act(async () => {});
    host.update('elsewhere', previewHtml(), 'another');
    expect(screen.queryByRole('button')).toBeNull();
    host.update('one', previewHtml());
    expect(screen.getByRole('button', { name: 'Play · Orbit' })).toBeTruthy();
    host.update('two', previewHtml('Rally'));
    expect(screen.getByRole('button', { name: 'settings.ghosts.detail.moreActions' })).toBeTruthy();
    host.update('one', stoppedHtml);
    expect(screen.getByRole('button', { name: 'Play · Rally' })).toBeTruthy();
    host.update('two', stoppedHtml);
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(<LocalHeader task="another" />);
    expect(await screen.findByRole('button', { name: 'settings.ghosts.detail.moreActions' })).toBeTruthy();
    view.rerender(<LocalHeader task={null} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers only cards from plugins that are on, approved and still allowed to show cards', async () => {
    const host = stubLocal(undefined, [plugin('studio', { enabled: false })]);
    render(<LocalHeader />);
    await act(async () => {});
    expect(screen.queryByRole('button')).toBeNull();
    host.plugins([plugin()]);
    expect(screen.getByRole('button', { name: 'Play · Orbit' })).toBeTruthy();
    for (const blocked of [
      plugin('studio', { approval: { state: 'pending' } }), plugin('studio', { manifest: { id: 'studio', name: 'studio' } }), plugin('other'),
    ]) {
      host.plugins([blocked]);
      expect(screen.queryByRole('button')).toBeNull();
    }
  });

  it('keeps fresh pushes and updated history cards ahead of older shortcuts at the menu limit', async () => {
    const host = stubLocal();
    const history = Promise.withResolvers<{ cards: ReturnType<typeof localCard>[] }>();
    host.listCardsBySession.mockReturnValueOnce(history.promise);
    render(<LocalHeader />);
    host.update('new', previewHtml('New'), 'game', 'studio', 20);
    await act(async () => history.resolve({
      cards: Array.from({ length: 16 }, (_, i) => localCard(`old-${i}`, previewHtml(`Game ${i}`), 'studio', i + 1)),
    }));

    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    const initial = await screen.findAllByRole('menuitem');
    expect(initial).toHaveLength(16);
    expect(initial[0].textContent).toBe('Play · New');
    expect(initial[1].textContent).toBe('Play · Game 15');
    expect(screen.queryByRole('menuitem', { name: 'Play · Game 0' })).toBeNull();

    host.update('old-0', previewHtml('Restarted'), 'game', 'studio', 21);
    const refreshed = screen.getAllByRole('menuitem');
    expect(refreshed).toHaveLength(16);
    expect(refreshed[0].textContent).toBe('Play · Restarted');
    expect(refreshed[1].textContent).toBe('Play · New');
    expect(screen.queryByRole('menuitem', { name: 'Play · Game 1' })).toBeNull();
  });

  it('keeps a shortcut without a pending label locked after delivery until the host unlocks it', async () => {
    const html = previewHtml().replace(' data-ghost-pending-label="Opening"', '');
    const host = stubLocal({ game: [localCard('one', html)] });
    render(<LocalHeader />);
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Play · Orbit' });
    host.dispatchCardAction.mockImplementationOnce(async () => {
      host.pending('one', { clickId: 'click', actionId: 'play', phase: 'pending', startedAt: Date.now() });
      return { ok: true };
    });

    await act(async () => { fireEvent.click(button); });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(host.dispatchCardAction).toHaveBeenCalledTimes(1);
    host.pending('one', null);
    expect(button.disabled).toBe(false);
  });

  it('waits while the card is already opening and reports only a click that was not delivered', async () => {
    const host = stubLocal();
    render(<LocalHeader />);
    const opening = { clickId: 'click', actionId: 'play', label: 'Opening', phase: 'pending', startedAt: Date.now() };
    await screen.findByRole('button', { name: 'Play · Orbit' });
    host.pending('one', opening);
    expect(screen.getByRole<HTMLButtonElement>('button').disabled).toBe(true);
    host.pending('one', null);
    expect(screen.getByRole<HTMLButtonElement>('button').disabled).toBe(false);

    host.dispatchCardAction.mockResolvedValue({ ok: false });
    host.getCardPendingSnapshot.mockResolvedValueOnce({ one: opening });
    await act(async () => { fireEvent.click(screen.getByRole('button')); });
    expect(mocks.error).not.toHaveBeenCalled();
    host.pending('one', null);
    await act(async () => { fireEvent.click(screen.getByRole('button')); });
    expect(mocks.error).toHaveBeenCalledWith('chat.ghostCall.actionNotSent');
  });

  it.each([
    { phase: 'rejected', note: 'Preview cannot start', ok: true, early: false, message: 'Preview cannot start' },
    { phase: 'unconfirmed', ok: true, early: false, message: 'chat.ghostCall.actionUnconfirmed' },
    { phase: 'rejected', ok: false, early: true, message: 'chat.ghostCall.actionRejected' },
  ])('reports $phase once when delivery returns $ok and the terminal event is early=$early', async ({ phase, note, ok, early, message }) => {
    const host = stubLocal();
    const delivery = Promise.withResolvers<{ ok: boolean }>();
    const pending = { clickId: 'new-click', actionId: 'play', label: 'Opening', phase: 'pending' };
    host.dispatchCardAction.mockReturnValueOnce(delivery.promise);
    render(<LocalHeader />);
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Play · Orbit' });
    fireEvent.click(button);
    host.pending('one', pending);
    if (early) host.pending('one', { ...pending, phase, note });
    expect(mocks.error).not.toHaveBeenCalled();
    await act(async () => delivery.resolve({ ok }));
    if (!early) {
      expect(button.disabled).toBe(true);
      host.pending('one', { ...pending, phase, note });
    }
    expect(button.disabled).toBe(false);
    host.pending('one', { ...pending, phase, note });
    expect(mocks.error.mock.calls).toEqual([[message]]);
  });

  it('ignores older notices, other card actions and results after switching tasks', async () => {
    const host = stubLocal({ game: [localCard()], another: [localCard('two')] });
    const old = { clickId: 'old-click', actionId: 'play', phase: 'rejected', note: 'Old error' };
    const pending = { clickId: 'new-click', actionId: 'play', label: 'Opening', phase: 'pending' };
    const view = render(<LocalHeader />);
    const button = await screen.findByRole('button', { name: 'Play · Orbit' });
    host.pending('one', old);
    host.dispatchCardAction.mockImplementationOnce(async () => {
      host.pending('one', old);
      host.pending('one', { clickId: 'stop-click', actionId: 'stop', phase: 'rejected' });
      host.pending('one', pending);
      return { ok: true };
    });
    await act(async () => { fireEvent.click(button); });
    await act(async () => { view.rerender(<LocalHeader task="another" />); });
    host.pending('one', { ...pending, phase: 'rejected' });
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it.each(['pending', 'rejected', 'unconfirmed'])('does not attribute a delayed %s snapshot to a new click', async phase => {
    const host = stubLocal();
    const snapshot = Promise.withResolvers<Record<string, unknown>>();
    const delivery = Promise.withResolvers<{ ok: boolean }>();
    host.getCardPendingSnapshot.mockReturnValueOnce(snapshot.promise);
    host.dispatchCardAction.mockReturnValueOnce(delivery.promise);
    render(<LocalHeader />);
    const button = await screen.findByRole('button', { name: 'Play · Orbit' });
    fireEvent.click(button);
    await act(async () => snapshot.resolve({
      one: { clickId: 'older', actionId: 'play', phase, note: 'Old error' },
    }));
    const current = { clickId: 'current', actionId: 'play', phase: 'pending' };
    host.pending('one', current);
    await act(async () => delivery.resolve({ ok: true }));
    expect(mocks.error).not.toHaveBeenCalled();
    host.pending('one', { ...current, phase: 'rejected', note: 'Current error' });
    expect(mocks.error.mock.calls).toEqual([['Current error']]);
  });

  it.each([false, true])('handles a buffered rejection after the button disappears (task switched: %s)', async switchTask => {
    const host = stubLocal();
    const delivery = Promise.withResolvers<{ ok: boolean }>();
    host.dispatchCardAction.mockReturnValueOnce(delivery.promise);
    const view = render(<LocalHeader />);
    fireEvent.click(await screen.findByRole('button', { name: 'Play · Orbit' }));
    const current = { clickId: 'current', actionId: 'play', phase: 'pending' };
    host.pending('one', current);
    host.pending('one', { ...current, phase: 'rejected' });
    host.update('one', stoppedHtml);
    expect(screen.queryByRole('button')).toBeNull();
    expect(mocks.error).not.toHaveBeenCalled();
    if (switchTask) await act(async () => { view.rerender(<LocalHeader task="another" />); });
    await act(async () => delivery.resolve({ ok: false }));
    expect(mocks.error.mock.calls).toEqual(switchTask ? [] : [['chat.ghostCall.actionRejected']]);
  });

  it('locks only the menu entries from pending cards and preserves notices for independent clicks', async () => {
    const host = stubLocal({ game: [localCard(), localCard('two', previewHtml('Rally'))] });
    const delivery = Promise.withResolvers<{ ok: boolean }>();
    render(<LocalHeader />);
    const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: 'settings.ghosts.detail.moreActions' });
    const pending = { clickId: 'orbit', actionId: 'play', phase: 'pending' };
    host.dispatchCardAction.mockImplementationOnce(async () => {
      host.pending('one', pending);
      return delivery.promise;
    });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'Play · Orbit' })); });
    expect(trigger.disabled).toBe(false);
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const orbit = await screen.findByRole('menuitem', { name: 'Play · Orbit' });
    const rally = screen.getByRole('menuitem', { name: 'Play · Rally' });
    expect(orbit.getAttribute('aria-disabled')).toBe('true');
    expect(rally.hasAttribute('aria-disabled')).toBe(false);
    await act(async () => { fireEvent.click(rally); });
    expect(host.dispatchCardAction.mock.calls).toEqual([['one', 'play'], ['two', 'play']]);
    host.pending('one', { ...pending, phase: 'rejected', note: 'Orbit unavailable' });
    await act(async () => delivery.resolve({ ok: true }));
    expect(mocks.error.mock.calls).toEqual([['Orbit unavailable']]);
  });
});
