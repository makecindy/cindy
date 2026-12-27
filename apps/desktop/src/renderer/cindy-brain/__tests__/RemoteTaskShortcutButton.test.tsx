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
import { RemoteTaskShortcutButton } from '../RemoteTaskShortcutButton';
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
  return shortcuts ? <RemoteTaskShortcutButton shortcuts={shortcuts} /> : null;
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
