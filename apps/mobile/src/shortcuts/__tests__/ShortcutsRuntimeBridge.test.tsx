// @vitest-environment jsdom
import { act, cleanup, render, type RenderResult } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing as authOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { ShortcutsRuntimeBridge, shouldRefreshShortcutActors } from '../ShortcutsBridge';

const h = vi.hoisted(() => ({
  auth: {
    initialized: true,
    isAuthenticated: true,
    accountGeneration: 1,
    user: { id: 'u1' },
  },
  presenceVersion: 1,
  status: 'online',
  appState: 'active',
  appStateListeners: new Set<(state: string) => void>(),
  readDeviceList: vi.fn(),
  actors: vi.fn(),
  cindyCompanionIds: vi.fn(),
  writeCatalog: vi.fn(),
}));

const chatApi = {
  enabled: true,
  client: { actors: h.actors, cindyCompanionIds: h.cindyCompanionIds },
};

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: {
    get currentState() {
      return h.appState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.appStateListeners.add(listener);
      return { remove: () => h.appStateListeners.delete(listener) };
    },
  },
}));
vi.mock('expo-linking', () => ({
  createURL: () => 'cindy://sessions/s1',
  addEventListener: () => ({ remove() {} }),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ navigate: vi.fn(), push: vi.fn(), replace: vi.fn(), setParams: vi.fn() }),
  useSegments: () => [],
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => chatApi }));
vi.mock('@/config/env', () => ({}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    status: h.status,
    presenceVersion: h.presenceVersion,
    rosterVersion: 0,
    readDeviceList: h.readDeviceList,
  }),
}));
vi.mock('@/device-link/mobileMakerTransport', () => ({}));
vi.mock('@/device-link/selfHostedRelay', () => ({ useSelfHostedRelay: () => null }));
vi.mock('@/notifications/backgroundWork', () => ({}));
vi.mock('@/notifications/taskBadgeSync', () => ({}));
vi.mock('@/session/mobileAttachmentUpload', () => ({}));
vi.mock('@/session/newSessionCreation', () => ({}));
vi.mock('@/session/mobileSessionResume', () => ({}));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: {
    getHomeSessions: () => [],
    getSessionLiveActivity: () => null,
    subscribeHomeStatus: () => () => {},
  },
}));
vi.mock('@/voice-call/mobileVoiceCallStore', () => ({}));
vi.mock('@/widgets/usageWidgetSync', () => ({ readUsageWidgetStore: () => null }));
vi.mock('../native', () => ({
  shortcutsNativeSupported: true,
  shortcutsNative: {
    writeCatalog: h.writeCatalog,
    readCatalog: () => null,
    clearCatalog: vi.fn(),
    addListener: () => ({ remove() {} }),
    consumePendingRequests: () => [],
  },
}));

const devices = [{ deviceId: 'pc', name: 'Studio', online: true, remoteControlEnabled: true }];
const actors = [
  { id: 'cindy', externalId: 'cindy-default', kind: 'bot', name: 'Cindy', homeDeviceId: 'pc', avatar: null },
];
const t0 = new Date('2026-12-20T08:00:00.000Z').getTime();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function writtenCatalogs() {
  return h.writeCatalog.mock.calls.map(([json]) => JSON.parse(json as string) as { companions: { botId: string }[] });
}

async function settle() {
  await act(async () => {
    for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
  });
}

async function mountBridge() {
  const view = render(<ShortcutsRuntimeBridge />);
  await settle();
  return view;
}

async function rerenderBridge(view: RenderResult) {
  view.rerender(<ShortcutsRuntimeBridge />);
  await settle();
}

async function bumpPresence(view: RenderResult) {
  h.presenceVersion += 1;
  await rerenderBridge(view);
}

async function returnToForeground() {
  h.appState = 'active';
  await act(async () => {
    for (const listener of h.appStateListeners) listener('active');
    await Promise.resolve();
  });
  await settle();
}

async function goToBackground() {
  h.appState = 'background';
  await act(async () => {
    for (const listener of h.appStateListeners) listener('background');
    await Promise.resolve();
  });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t0);
  h.auth = { initialized: true, isAuthenticated: true, accountGeneration: 1, user: { id: 'u1' } };
  h.presenceVersion = 1;
  h.status = 'online';
  h.appState = 'active';
  h.appStateListeners.clear();
  h.readDeviceList.mockReset().mockResolvedValue({ devices });
  h.actors.mockReset().mockResolvedValue(actors);
  h.cindyCompanionIds.mockReset().mockResolvedValue(['cindy-default']);
  h.writeCatalog.mockReset().mockReturnValue(true);
  setMobileAuthOwner('u1');
});

afterEach(() => {
  cleanup();
  authOwner.reset();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('ShortcutsRuntimeBridge catalog sync', () => {
  it('refreshes the device directory on a presence bump without re-reading actors', async () => {
    const view = await mountBridge();
    expect(h.readDeviceList).toHaveBeenCalledTimes(1);
    expect(h.actors).toHaveBeenCalledTimes(1);
    expect(h.cindyCompanionIds).toHaveBeenCalledTimes(1);
    expect(h.writeCatalog).toHaveBeenCalledTimes(1);

    await bumpPresence(view);

    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect(h.actors).toHaveBeenCalledTimes(1);
    expect(h.cindyCompanionIds).toHaveBeenCalledTimes(1);
  });

  it('reuses actors across a device link status flip', async () => {
    const view = await mountBridge();
    expect(h.actors).toHaveBeenCalledTimes(1);

    h.status = 'connecting';
    await rerenderBridge(view);
    h.status = 'online';
    await rerenderBridge(view);

    expect(h.readDeviceList).toHaveBeenCalledTimes(3);
    expect(h.actors).toHaveBeenCalledTimes(1);
    expect(h.cindyCompanionIds).toHaveBeenCalledTimes(1);
  });

  it('still writes the companion catalog when a presence bump supersedes an in-flight actors read', async () => {
    const slow = deferred<typeof actors>();
    h.actors.mockReturnValueOnce(slow.promise);
    const view = await mountBridge();
    expect(h.actors).toHaveBeenCalledTimes(1);
    expect(h.writeCatalog).not.toHaveBeenCalled();

    await bumpPresence(view);

    expect(h.actors).toHaveBeenCalledTimes(2);
    const companion = expect.objectContaining({ botId: 'cindy-default' });
    expect(writtenCatalogs()).toEqual([expect.objectContaining({ companions: [companion] })]);
    slow.resolve(actors);
    await settle();
    expect(h.writeCatalog).toHaveBeenCalledTimes(1);
  });

  it('re-reads actors when the app returns to the foreground', async () => {
    const view = await mountBridge();
    await bumpPresence(view);
    expect(h.actors).toHaveBeenCalledTimes(1);

    await returnToForeground();

    expect(h.readDeviceList).toHaveBeenCalledTimes(3);
    expect(h.actors).toHaveBeenCalledTimes(2);
    expect(h.cindyCompanionIds).toHaveBeenCalledTimes(2);
  });

  it('re-reads actors on a presence bump once the minimum interval has elapsed', async () => {
    const view = await mountBridge();

    vi.setSystemTime(t0 + 59_999);
    await bumpPresence(view);
    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect(h.actors).toHaveBeenCalledTimes(1);

    vi.setSystemTime(t0 + 60_000);
    await bumpPresence(view);
    expect(h.readDeviceList).toHaveBeenCalledTimes(3);
    expect(h.actors).toHaveBeenCalledTimes(2);
  });

  it('re-reads actors for a new account on the same mount', async () => {
    const view = await mountBridge();
    expect(h.actors).toHaveBeenCalledTimes(1);

    h.auth = { initialized: true, isAuthenticated: true, accountGeneration: 2, user: { id: 'u2' } };
    setMobileAuthOwner('u2');
    await rerenderBridge(view);

    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect(h.actors).toHaveBeenCalledTimes(2);
  });

  it('retries a failed actors read on the next presence bump', async () => {
    h.actors.mockResolvedValueOnce(null);
    const view = await mountBridge();
    expect(h.actors).toHaveBeenCalledTimes(1);
    expect(h.cindyCompanionIds).not.toHaveBeenCalled();

    await bumpPresence(view);

    expect(h.actors).toHaveBeenCalledTimes(2);
    expect(h.cindyCompanionIds).toHaveBeenCalledTimes(1);
  });

  it('keeps owing a foreground actors refresh when a presence bump restarts the sync mid-read', async () => {
    const renamed = [{ ...actors[0], name: 'Cindy Renamed' }];
    const abandoned = deferred<typeof actors>();
    const fresh = deferred<typeof actors>();
    const view = await mountBridge();

    vi.setSystemTime(t0 + 30_000);
    h.actors.mockReturnValueOnce(abandoned.promise).mockReturnValueOnce(fresh.promise);
    await returnToForeground();
    expect(h.actors).toHaveBeenCalledTimes(2);

    await bumpPresence(view);

    expect(h.actors).toHaveBeenCalledTimes(3);
    fresh.resolve(renamed);
    await settle();
    abandoned.resolve(actors);
    await settle();
    const companion = expect.objectContaining({ botId: 'cindy-default', name: 'Cindy Renamed' });
    expect(writtenCatalogs().at(-1)).toEqual(expect.objectContaining({ companions: [companion] }));
  });

  it('keeps owing a foreground actors refresh until a read succeeds', async () => {
    const view = await mountBridge();

    vi.setSystemTime(t0 + 30_000);
    h.actors.mockResolvedValueOnce(null);
    await returnToForeground();
    expect(h.actors).toHaveBeenCalledTimes(2);

    await bumpPresence(view);

    expect(h.actors).toHaveBeenCalledTimes(3);
    expect(h.cindyCompanionIds).toHaveBeenCalledTimes(2);

    await bumpPresence(view);

    expect(h.actors).toHaveBeenCalledTimes(3);
  });

  it('keeps owing a foreground actors refresh when an older pending read finishes first', async () => {
    const renamed = [{ ...actors[0], name: 'Cindy Renamed' }];
    const older = deferred<typeof actors>();
    const heldDevices = deferred<{ devices: typeof devices }>();
    const view = await mountBridge();

    vi.setSystemTime(t0 + 61_000);
    h.actors.mockReturnValueOnce(older.promise).mockResolvedValueOnce(renamed);
    await bumpPresence(view);
    expect(h.actors).toHaveBeenCalledTimes(2);

    h.readDeviceList.mockReturnValueOnce(heldDevices.promise);
    await goToBackground();
    await returnToForeground();
    expect(h.readDeviceList).toHaveBeenCalledTimes(3);

    older.resolve(actors);
    await settle();
    heldDevices.resolve({ devices });
    await settle();

    expect(h.actors).toHaveBeenCalledTimes(3);
    const companion = expect.objectContaining({ botId: 'cindy-default', name: 'Cindy Renamed' });
    expect(writtenCatalogs().at(-1)).toEqual(expect.objectContaining({ companions: [companion] }));
  });

  it('does not let an older read overwrite the foreground refresh result', async () => {
    const renamed = [{ ...actors[0], name: 'Cindy Renamed' }];
    const heldProfiles = deferred<string[]>();
    const view = await mountBridge();

    vi.setSystemTime(t0 + 61_000);
    h.cindyCompanionIds.mockReturnValueOnce(heldProfiles.promise);
    await bumpPresence(view);
    expect(h.cindyCompanionIds).toHaveBeenCalledTimes(2);

    h.actors.mockResolvedValueOnce(renamed);
    await goToBackground();
    await returnToForeground();

    expect(h.actors).toHaveBeenCalledTimes(3);
    const companion = expect.objectContaining({ botId: 'cindy-default', name: 'Cindy Renamed' });
    expect(writtenCatalogs().at(-1)).toEqual(expect.objectContaining({ companions: [companion] }));

    heldProfiles.resolve(['cindy-default']);
    await settle();

    expect(h.writeCatalog).toHaveBeenCalledTimes(2);
    expect(writtenCatalogs().at(-1)).toEqual(expect.objectContaining({ companions: [companion] }));
  });
});

describe('shouldRefreshShortcutActors', () => {
  it('refreshes when never read, when forced, or once the minimum interval has elapsed', () => {
    expect(shouldRefreshShortcutActors(0, 1_000, false)).toBe(true);
    expect(shouldRefreshShortcutActors(1_000, 1_000 + 59_999, false)).toBe(false);
    expect(shouldRefreshShortcutActors(1_000, 1_000 + 60_000, false)).toBe(true);
    expect(shouldRefreshShortcutActors(1_000, 1_000 + 1, true)).toBe(true);
  });
});
