import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recognizeLinuxDebDesktopName } from '../linuxDesktopName';

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown;

const registeredHandlers = new Map<string, IpcHandler>();
const setBadgeCount = vi.fn();
const dockSetBadge = vi.fn();
const flashFrame = vi.fn();
const setOverlayIcon = vi.fn();
const warn = vi.fn();
const onSessionAttentionMarked = vi.fn();
const onSessionAttentionCleared = vi.fn();
const webContentsSend = vi.fn();
const originalPlatform = process.platform;
const mainWebContents = { isFocused: () => windowFocused };
let windowReady = true;
let windowFocused = false;
const assertTrustedAppRendererEvent = vi.fn();
const overlayIcon = {};
const createWindowsBadgeIcon = vi.fn((count: number) => (count > 0 ? overlayIcon : null));
let badgeDescription = 'Tasks needing attention: {{count}}';
let owner = { dataOwnerId: 'owner-a' as string | null, generation: 1 };
vi.mock('../appSessionState', () => ({ getActiveAppSession: () => owner }));

function publish(
  event: unknown,
  count: unknown,
  sessionIds = ['late-notification'],
  stamp = owner,
) {
  return registeredHandlers.get('notification:set-app-attention-count')!(event, {
    count,
    sessionIds,
    dataOwnerId: stamp.dataOwnerId,
    ownerGeneration: stamp.generation,
  });
}

vi.mock('../windowsBadgeIcon', () => ({ createWindowsBadgeIcon }));
vi.mock('../windowsTaskbarBadge', () => ({
  setWindowsTaskbarBadge: (
    win: { setOverlayIcon: typeof setOverlayIcon },
    count: number,
    description: string,
  ) => win.setOverlayIcon(createWindowsBadgeIcon(count), description),
}));
vi.mock('../i18n.desktop', () => ({ t: () => badgeDescription }));

vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent }));

vi.mock('electron', () => ({
  app: {
    setBadgeCount,
    dock: { setBadge: dockSetBadge },
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredHandlers.set(channel, handler);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { send: webContentsSend },
      },
    ],
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ warn }),
}));

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

async function freshService(
  platform: NodeJS.Platform = 'darwin',
  overrides: Partial<import('../appBadgeService').AppBadgeServiceDeps> = {},
) {
  vi.resetModules();
  registeredHandlers.clear();
  setPlatform(platform);
  const service = await import('../appBadgeService');
  service.initAppBadgeService({
    getWindow: () =>
      windowReady
        ? ({
            isDestroyed: () => false,
            isFocused: () => windowFocused,
            webContents: mainWebContents,
            flashFrame,
            setOverlayIcon,
          } as never)
        : null,
    onSessionAttentionMarked,
    onSessionAttentionCleared,
    ...overrides,
  });
  setBadgeCount.mockClear();
  dockSetBadge.mockClear();
  flashFrame.mockClear();
  setOverlayIcon.mockClear();
  onSessionAttentionMarked.mockClear();
  onSessionAttentionCleared.mockClear();
  return service;
}

beforeEach(() => {
  windowReady = true;
  windowFocused = false;
  badgeDescription = 'Tasks needing attention: {{count}}';
  owner = { dataOwnerId: 'owner-a', generation: 1 };
  createWindowsBadgeIcon.mockClear();
  assertTrustedAppRendererEvent.mockReset();
  setBadgeCount.mockReset();
  dockSetBadge.mockReset();
  flashFrame.mockReset();
  setOverlayIcon.mockReset();
  warn.mockClear();
  onSessionAttentionMarked.mockClear();
  onSessionAttentionCleared.mockClear();
  webContentsSend.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  setPlatform(originalPlatform);
});

describe('appBadgeService', () => {
  it('takes late hidden Make notifications from the raw catalog and keeps off-catalog ids out of the badge', async () => {
    const service = await freshService();
    service.markSessionNeedsAttention('hidden-make');
    expect(service.getAttentionCount()).toBe(1);
    await publish({ sender: mainWebContents }, 0, ['hidden-make', 'hidden-make-merge']);
    expect(service.getAttentionCount()).toBe(0);
    service.markSessionNeedsAttention('hidden-make-merge');
    expect(service.getAttentionCount()).toBe(0);
    service.markSessionNeedsAttention('bot-task');
    expect(service.getAttentionCount()).toBe(0);
  });

  it.each([
    [false, 0],
    [false, 1],
    [true, 0],
    [true, 1],
  ] as const)(
    'replays Windows attention on window readiness without a projection after reset=%s count=%s',
    async (reset, count) => {
      windowReady = false;
      const service = await freshService('win32');
      if (reset) service.clearAllSessionAttention();
      if (count) service.markSessionNeedsAttention('early-task');
      expect(service.getAttentionCount()).toBe(count);
      expect(setOverlayIcon).not.toHaveBeenCalled();
      windowReady = true;
      service.refreshWindowsAppBadge();
      expect(setOverlayIcon).toHaveBeenCalledTimes(1);
      expect(setOverlayIcon).toHaveBeenLastCalledWith(
        count ? overlayIcon : null,
        count ? 'Tasks needing attention: 1' : '',
      );
      await publish({ sender: mainWebContents }, count, ['early-task']);
      expect(setOverlayIcon).toHaveBeenCalledTimes(1);
    },
  );

  it('uses the current total without treating a snapshot as an acknowledgement', async () => {
    const service = await freshService();
    const event = { sender: mainWebContents };
    await publish(event, 3);
    expect(service.getAttentionCount()).toBe(3);
    expect(dockSetBadge).toHaveBeenLastCalledWith('3');
    expect(onSessionAttentionMarked).not.toHaveBeenCalled();
    expect(onSessionAttentionCleared).not.toHaveBeenCalled();
    expect(webContentsSend).not.toHaveBeenCalled();

    service.markSessionNeedsAttention('late-notification');
    service.clearSessionAttention('late-notification');
    expect(service.getAttentionCount()).toBe(3);
    await publish(event, 2);
    expect(dockSetBadge).toHaveBeenLastCalledWith('2');
    await publish(event, 0);
    expect(dockSetBadge).toHaveBeenLastCalledWith('');
  });

  it('counts the projection once it arrives while keeping off-catalog attention in the event ledger', async () => {
    const service = await freshService();
    const event = { sender: mainWebContents };
    service.markSessionNeedsAttention('early-task');
    service.markSessionNeedsAttention('early-task');
    expect(service.getAttentionCount()).toBe(1);
    service.markSessionNeedsAttention('late-review-run');
    expect(service.getAttentionCount()).toBe(2);
    await publish(event, 3, ['a', 'b', 'c']);
    expect(service.getAttentionCount()).toBe(3);
    expect(service.hasSessionAttention('early-task')).toBe(true);
    expect(service.hasSessionAttention('late-review-run')).toBe(true);
    await publish(event, 2, ['a', 'b', 'c']);
    expect(service.getAttentionCount()).toBe(2);
    expect(service.hasSessionAttention('late-review-run')).toBe(true);
    service.clearSessionAttention('bot-task');
    expect(service.getAttentionCount()).toBe(2);
    service.markSessionNeedsAttention('bot-task');
    service.markSessionNeedsAttention('bot-task');
    expect(service.getAttentionCount()).toBe(2);
    await publish(event, 3, ['a', 'b', 'c', 'bot-task']);
    expect(service.getAttentionCount()).toBe(3);
    await publish(event, 0, []);
    expect(service.getAttentionCount()).toBe(0);
    service.clearAllSessionAttention();
    expect(service.getAttentionCount()).toBe(0);
  });

  it('rejects secondary windows, untrusted frames and invalid totals', async () => {
    await freshService();
    await expect(publish({ sender: {} }, 4)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    for (const count of [-1, 1.5, NaN, Infinity, '3', Number.MAX_SAFE_INTEGER + 1]) {
      await expect(publish({ sender: mainWebContents }, count)).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
      });
    }
    const handler = registeredHandlers.get('notification:set-app-attention-count')!;
    for (const snapshot of [
      3,
      { count: 3 },
      { count: 3, sessionIds: [null], dataOwnerId: 'owner-a', ownerGeneration: 1 },
    ]) {
      await expect(handler({ sender: mainWebContents }, snapshot)).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
      });
    }
    assertTrustedAppRendererEvent.mockImplementationOnce(() => {
      throw new Error('untrusted frame');
    });
    await expect(publish({ sender: mainWebContents }, 4)).rejects.toThrow('untrusted frame');
    expect(setBadgeCount).not.toHaveBeenCalled();
  });

  it('rejects oversized snapshots atomically and bounds repeated batches', async () => {
    const service = await freshService();
    const event = { sender: mainWebContents };
    await publish(event, 3, []);
    for (const ids of [Array(10_001).fill('id'), ['x'.repeat(513)]]) {
      await expect(publish(event, 99, ids)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      expect(service.getAttentionCount()).toBe(3);
    }
    const ids = Array.from({ length: 10_000 }, (_, index) => `id-${index}`);
    for (let batch = 0; batch < 10; batch++) {
      await publish(
        event,
        3,
        ids.map((id) => `${batch}-${id}`),
      );
    }
    await publish(event, 4, ['0-id-0', '0-id-0']);
    await expect(publish(event, 99, ['new-id'])).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(service.getAttentionCount()).toBe(4);
    service.markSessionNeedsAttention('new-id');
    expect(service.getAttentionCount()).toBe(4);
    service.clearAllSessionAttention();
    await publish(event, 1, ['x'.repeat(512)]);
    expect(service.getAttentionCount()).toBe(1);
  });

  it.each(['darwin', 'win32'] as const)(
    'bounds projected totals before mutation on %s',
    async (platform) => {
      const service = await freshService(platform);
      const event = { sender: mainWebContents };
      await publish(event, 10_000);
      setBadgeCount.mockClear();
      setOverlayIcon.mockClear();
      for (const count of [10_001, Number.MAX_SAFE_INTEGER]) {
        await expect(publish(event, count, ['rejected-id'])).rejects.toMatchObject({
          code: 'INVALID_PARAMS',
        });
        expect(service.getAttentionCount()).toBe(10_000);
      }
      expect(setBadgeCount).not.toHaveBeenCalled();
      expect(setOverlayIcon).not.toHaveBeenCalled();
      service.markSessionNeedsAttention('rejected-id');
      expect(service.getAttentionCount()).toBe(10_000);
      await publish(event, 0, []);
      expect(service.getAttentionCount()).toBe(0);
    },
  );

  it('clears the previous owner total until the new owner publishes its inventory', async () => {
    const service = await freshService();
    await publish({ sender: mainWebContents }, 3);
    service.clearAllSessionAttention();
    expect(service.getAttentionCount()).toBe(0);
    expect(dockSetBadge).toHaveBeenLastCalledWith('');
    expect(onSessionAttentionCleared).not.toHaveBeenCalled();
    const previousOwner = owner;
    owner = { dataOwnerId: null, generation: 2 };
    service.markSessionNeedsAttention('late-signed-out-event');
    await publish({ sender: mainWebContents }, 3, [], previousOwner);
    expect(service.getAttentionCount()).toBe(0);
    owner = { dataOwnerId: 'owner-b', generation: 3 };
    await publish({ sender: mainWebContents }, 3, [], previousOwner);
    expect(service.getAttentionCount()).toBe(0);
    await publish({ sender: mainWebContents }, 1);
    expect(service.getAttentionCount()).toBe(1);
  });

  it('macOS uses numeric Dock badge count and deduplicates sessions', async () => {
    const service = await freshService('darwin');

    service.markSessionNeedsAttention('s1');
    service.markSessionNeedsAttention('s1');
    service.markSessionNeedsAttention('s2');

    expect(service.getAttentionCount()).toBe(2);
    expect(service.hasSessionAttention('s1')).toBe(true);
    expect(service.hasSessionAttention('missing')).toBe(false);
    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    expect(dockSetBadge).toHaveBeenLastCalledWith('2');
    expect(onSessionAttentionMarked).toHaveBeenCalledTimes(2);
    expect(onSessionAttentionMarked).toHaveBeenNthCalledWith(1, 's1');
    expect(onSessionAttentionMarked).toHaveBeenNthCalledWith(2, 's2');
  });

  it('clears macOS badge when all sessions are read', async () => {
    const service = await freshService('darwin');

    service.markSessionNeedsAttention('s1');
    service.clearSessionAttention('s1');

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(dockSetBadge).toHaveBeenLastCalledWith('');
  });

  it('clears app-level badges on shutdown without acknowledging tasks', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');
    service.markSessionNeedsAttention('s2');

    service.clearAllSessionAttention();

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(dockSetBadge).toHaveBeenLastCalledWith('');
    expect(onSessionAttentionCleared).not.toHaveBeenCalled();
  });

  it('still reports an explicit session read after app-level badges were reset', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');
    service.clearAllSessionAttention();
    onSessionAttentionCleared.mockClear();

    service.clearSessionAttention('s1');

    expect(service.getAttentionCount()).toBe(0);
    expect(onSessionAttentionCleared).toHaveBeenCalledTimes(1);
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'passive');
  });

  it('Windows flashes taskbar while sessions need attention and stops after clear', async () => {
    const service = await freshService('win32');

    service.markSessionNeedsAttention('s1');
    service.clearSessionAttention('s1');

    expect(flashFrame).toHaveBeenNthCalledWith(1, true);
    expect(setOverlayIcon).toHaveBeenNthCalledWith(1, overlayIcon, 'Tasks needing attention: 1');
    expect(flashFrame).toHaveBeenLastCalledWith(false);
    expect(setOverlayIcon).toHaveBeenLastCalledWith(null, '');
  });

  it('redraws a lower Windows badge without flashing again', async () => {
    await freshService('win32');
    await publish({ sender: mainWebContents }, 2);
    expect(flashFrame).toHaveBeenLastCalledWith(true);
    flashFrame.mockClear();

    await publish({ sender: mainWebContents }, 1);
    expect(setOverlayIcon).toHaveBeenLastCalledWith(overlayIcon, 'Tasks needing attention: 1');
    expect(flashFrame).not.toHaveBeenCalled();

    await publish({ sender: mainWebContents }, 0);
    expect(flashFrame).toHaveBeenLastCalledWith(false);
  });

  it('flashes Windows for new attention independently of a positive total change', async () => {
    await freshService('win32');
    const send = registeredHandlers.get('notification:set-app-attention-count')!;
    const snapshot = { sessionIds: [], dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
    await send({ sender: mainWebContents }, { ...snapshot, count: 2, windowsHasNewAttention: false });
    expect(setOverlayIcon).toHaveBeenLastCalledWith(overlayIcon, 'Tasks needing attention: 2');
    expect(flashFrame).not.toHaveBeenCalled();

    await send({ sender: mainWebContents }, { ...snapshot, count: 2, windowsHasNewAttention: true });
    await send({ sender: mainWebContents }, { ...snapshot, count: 1, windowsHasNewAttention: true });
    expect(setOverlayIcon).toHaveBeenLastCalledWith(overlayIcon, 'Tasks needing attention: 1');
    expect(flashFrame.mock.calls).toEqual([[true], [true]]);
  });

  it('refreshes Windows descriptions without changing attention or flashing again', async () => {
    const service = await freshService('win32');
    await publish({ sender: mainWebContents }, 3);
    flashFrame.mockClear();
    badgeDescription = '需要关注的任务：{{count}}';
    service.refreshWindowsAppBadge();
    expect(setOverlayIcon).toHaveBeenLastCalledWith(overlayIcon, '需要关注的任务：3');
    expect(service.getAttentionCount()).toBe(3);
    expect(flashFrame).not.toHaveBeenCalled();
    await publish({ sender: mainWebContents }, 0);
    flashFrame.mockClear();
    service.refreshWindowsAppBadge();
    expect(setOverlayIcon).toHaveBeenLastCalledWith(null, '');
    expect(flashFrame).not.toHaveBeenCalled();
  });

  it('Windows uses the projected total and keeps exact counts in the description', async () => {
    await freshService('win32');
    await publish({ sender: mainWebContents }, 123);
    expect(createWindowsBadgeIcon).toHaveBeenLastCalledWith(123);
    expect(setOverlayIcon).toHaveBeenLastCalledWith(overlayIcon, 'Tasks needing attention: 123');
    await publish({ sender: mainWebContents }, 0);
    expect(setOverlayIcon).toHaveBeenLastCalledWith(null, '');
  });

  it('Linux sets Unity badge count and flashes taskbar for attention, clearing on zero and focus', async () => {
    vi.stubEnv('XDG_CURRENT_DESKTOP', 'KDE');
    vi.stubEnv('XDG_SESSION_DESKTOP', 'KDE');
    const service = await freshService('linux');

    service.markSessionNeedsAttention('s1');
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(flashFrame).toHaveBeenLastCalledWith(true);
    expect(dockSetBadge).not.toHaveBeenCalled();

    service.clearSessionAttention('s1');
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(flashFrame).toHaveBeenLastCalledWith(false);
  });

  it('Linux follows Windows flash semantics for projection updates and suppresses flash while focused', async () => {
    vi.stubEnv('XDG_CURRENT_DESKTOP', 'KDE');
    vi.stubEnv('XDG_SESSION_DESKTOP', 'KDE');
    const service = await freshService('linux');
    const send = registeredHandlers.get('notification:set-app-attention-count')!;
    const snapshot = { sessionIds: [], dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };

    await send({ sender: mainWebContents }, { ...snapshot, count: 2, windowsHasNewAttention: false });
    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    expect(flashFrame).not.toHaveBeenCalled();

    await send({ sender: mainWebContents }, { ...snapshot, count: 2, windowsHasNewAttention: true });
    await send({ sender: mainWebContents }, { ...snapshot, count: 1, windowsHasNewAttention: true });
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(flashFrame.mock.calls).toEqual([[true], [true]]);

    flashFrame.mockClear();
    await send({ sender: mainWebContents }, { ...snapshot, count: 1, windowsHasNewAttention: false });
    expect(flashFrame).not.toHaveBeenCalled();

    windowFocused = true;
    await send({ sender: mainWebContents }, { ...snapshot, count: 2, windowsHasNewAttention: true });
    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    expect(flashFrame).not.toHaveBeenCalled();

    service.clearLinuxAttentionFlash();
    expect(flashFrame).toHaveBeenLastCalledWith(false);

    flashFrame.mockClear();
    await send({ sender: mainWebContents }, { ...snapshot, count: 0 });
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(flashFrame).toHaveBeenLastCalledWith(false);
  });

  it.each(['ubuntu:GNOME', 'GNOME', 'pop:GNOME', 'GNOME-Classic:GNOME'])(
    'Linux keeps the badge but skips the attention flash on GNOME (%s)',
    async (desktop) => {
      vi.stubEnv('XDG_CURRENT_DESKTOP', desktop);
      vi.stubEnv('XDG_SESSION_DESKTOP', '');
      const service = await freshService('linux');
      service.markSessionNeedsAttention('s1');
      expect(setBadgeCount).toHaveBeenLastCalledWith(1);
      expect(flashFrame).not.toHaveBeenCalledWith(true);
    },
  );

  it.each([
    ['linux', 'KDE'],
    ['win32', ''],
  ] as const)('%s clearing one of several unread sessions does not flash again', async (platform, desktop) => {
    vi.stubEnv('XDG_CURRENT_DESKTOP', desktop);
    vi.stubEnv('XDG_SESSION_DESKTOP', desktop);
    const service = await freshService(platform);
    service.markSessionNeedsAttention('s1');
    service.markSessionNeedsAttention('s2');
    expect(flashFrame).toHaveBeenLastCalledWith(true);
    flashFrame.mockClear();

    service.clearSessionAttention('s1');
    expect(flashFrame).not.toHaveBeenCalled();
    expect(service.getAttentionCount()).toBe(1);

    service.clearSessionAttention('s2');
    expect(flashFrame).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('Linux degrades safely when setBadgeCount or flashFrame is unsupported or throws', async () => {
    vi.stubEnv('XDG_CURRENT_DESKTOP', 'KDE');
    vi.stubEnv('XDG_SESSION_DESKTOP', 'KDE');
    const service = await freshService('linux');
    setBadgeCount.mockReturnValue(false);
    service.markSessionNeedsAttention('s1');
    expect(service.getAttentionCount()).toBe(1);
    expect(flashFrame).toHaveBeenLastCalledWith(true);

    setBadgeCount.mockImplementation(() => {
      throw new Error('Unity Launcher D-Bus unavailable');
    });
    flashFrame.mockImplementation(() => {
      throw new Error('flashFrame unsupported');
    });
    expect(() => service.markSessionNeedsAttention('s2')).not.toThrow();
    expect(service.getAttentionCount()).toBe(2);
    expect(flashFrame).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();

    windowReady = false;
    setBadgeCount.mockReset();
    expect(() => service.clearAllSessionAttention()).not.toThrow();
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(service.getAttentionCount()).toBe(0);
  });

  it.each([
    {
      label: 'standard .deb package',
      exe: '/usr/lib/cindy/Cindy',
      links: { '/usr/lib/cindy/Cindy': '/usr/lib/cindy/Cindy', '/usr/bin/cindy': '/usr/lib/cindy/Cindy' },
      expected: 'cindy.desktop',
    },
    {
      label: 'dev .deb package',
      exe: '/usr/lib/cindydev/CindyDev',
      links: { '/usr/lib/cindydev/CindyDev': '/usr/lib/cindydev/CindyDev', '/usr/bin/cindydev': '/usr/lib/cindydev/CindyDev' },
      expected: 'cindydev.desktop',
    },
    {
      label: 'mismatched /usr/bin symlink',
      exe: '/usr/lib/cindy/Cindy',
      links: { '/usr/lib/cindy/Cindy': '/usr/lib/cindy/Cindy', '/usr/bin/cindy': '/usr/lib/other/Other' },
      expected: null,
    },
    {
      label: 'non-/usr/lib unpacked build',
      exe: '/opt/cindy/Cindy',
      links: { '/opt/cindy/Cindy': '/opt/cindy/Cindy' },
      expected: null,
    },
  ])('recognizes Debian desktop entry name for $label', ({ exe, links, expected }) => {
    const resolve = (target: string) => {
      if (target in links) return links[target as keyof typeof links]!;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    expect(recognizeLinuxDebDesktopName(exe, resolve)).toBe(expected);
  });

  it('clear IPC removes a session attention badge', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');

    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1');

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'passive');
  });

  it('clear IPC reports explicit read acknowledgement even when the app badge is already clear', async () => {
    const service = await freshService('darwin');

    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1');

    expect(service.getAttentionCount()).toBe(0);
    expect(setBadgeCount).not.toHaveBeenCalled();
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'passive');
  });

  it('clear IPC forwards an explicit intent to the attention bridge', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');

    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1', 'explicit');

    expect(service.getAttentionCount()).toBe(0);
    expect(onSessionAttentionCleared).toHaveBeenCalledWith('s1', 'explicit');
  });

  it('broadcasts session-attention-cleared to windows on every clear (remote-originated included)', async () => {
    const service = await freshService('darwin');
    service.markSessionNeedsAttention('s1');
    webContentsSend.mockClear();

    await registeredHandlers.get('notification:clear-session-attention')?.({}, 's1', 'explicit');

    expect(webContentsSend).toHaveBeenCalledWith(service.SESSION_ATTENTION_CLEARED_CHANNEL, {
      sessionId: 's1',
      intent: 'explicit',
    });
  });

  it('broadcasts even when the badge set has no entry (island may still hold unread)', async () => {
    const service = await freshService('darwin');
    webContentsSend.mockClear();

    service.clearSessionAttention('s1');

    expect(webContentsSend).toHaveBeenCalledWith(service.SESSION_ATTENTION_CLEARED_CHANNEL, {
      sessionId: 's1',
      intent: 'passive',
    });
  });

  it('mark IPC adds a session attention badge', async () => {
    const service = await freshService('darwin');

    await registeredHandlers.get('notification:mark-session-attention')?.({}, 's1');

    expect(service.getAttentionCount()).toBe(1);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(dockSetBadge).toHaveBeenLastCalledWith('1');
  });

  it('mark-session-unread IPC broadcasts marked event and honors handler refusal', async () => {
    const onSessionManualUnreadMarked = vi
      .fn()
      .mockResolvedValueOnce({ marked: true, completionToken: 'manual:tok-1' })
      .mockResolvedValueOnce({ marked: false });
    const service = await freshService('darwin', {
      onSessionManualUnreadMarked,
      onListManualUnread: () => ['s-manual'],
    });
    webContentsSend.mockClear();

    const accepted = await registeredHandlers.get('notification:mark-session-unread')?.({}, 's-manual');
    expect(accepted).toEqual({ marked: true, completionToken: 'manual:tok-1' });
    expect(service.hasSessionAttention('s-manual')).toBe(true);
    expect(webContentsSend).toHaveBeenCalledWith(service.SESSION_ATTENTION_MARKED_CHANNEL, {
      sessionId: 's-manual',
      completionToken: 'manual:tok-1',
    });

    webContentsSend.mockClear();
    const refused = await registeredHandlers.get('notification:mark-session-unread')?.({}, 's-busy');
    expect(refused).toEqual({ marked: false });
    expect(service.hasSessionAttention('s-busy')).toBe(false);
    expect(webContentsSend).not.toHaveBeenCalled();

    const listed = await registeredHandlers.get(service.SESSION_MANUAL_UNREAD_LIST_CHANNEL)?.({});
    expect(listed).toEqual(['s-manual']);
  });

  it('broadcasts marked event before onSessionManualUnreadMarked publishes activity and avoids duplicate sends', async () => {
    const order: string[] = [];
    const service = await freshService('darwin', {
      onSessionManualUnreadMarked: async (_sessionId, onMarked) => {
        const result = { marked: true, completionToken: 'manual:tok-order' };
        onMarked?.(result);
        order.push('publish-activity');
        return result;
      },
    });
    webContentsSend.mockImplementation((channel: string) => {
      if (channel === service.SESSION_ATTENTION_MARKED_CHANNEL) order.push('broadcast-marked');
    });

    const accepted = await registeredHandlers.get('notification:mark-session-unread')?.({}, 's-order');
    expect(accepted).toEqual({ marked: true, completionToken: 'manual:tok-order' });
    expect(order).toEqual(['broadcast-marked', 'publish-activity']);
    expect(service.hasSessionAttention('s-order')).toBe(true);
    expect(
      webContentsSend.mock.calls.filter(([ch]) => ch === service.SESSION_ATTENTION_MARKED_CHANNEL),
    ).toHaveLength(1);
  });

  it('clear IPC with stale expectedCompletionToken does not clear badge or broadcast cleared', async () => {
    const onClear = vi.fn().mockReturnValue(false);
    const service = await freshService('darwin', { onSessionAttentionCleared: onClear });
    service.markSessionNeedsAttention('s-stale');
    webContentsSend.mockClear();

    await registeredHandlers.get('notification:clear-session-attention')?.(
      {},
      's-stale',
      'explicit',
      'old-token',
    );

    expect(onClear).toHaveBeenCalledWith('s-stale', 'explicit', 'old-token');
    expect(service.hasSessionAttention('s-stale')).toBe(true);
    expect(webContentsSend).not.toHaveBeenCalled();
  });

  it('broadcasts confirmed completionToken and fromRemote for cross-device passive clears', async () => {
    const onClear = vi
      .fn()
      .mockReturnValueOnce({ cleared: false })
      .mockReturnValueOnce({ cleared: true, completionToken: 'manual:tok-9' });
    const service = await freshService('darwin', { onSessionAttentionCleared: onClear });
    service.markSessionNeedsAttention('s-remote');
    webContentsSend.mockClear();

    service.clearSessionAttention('s-remote', 'passive', undefined, { fromRemote: true });
    expect(onClear).toHaveBeenLastCalledWith('s-remote', 'passive', undefined, { fromRemote: true });
    expect(service.hasSessionAttention('s-remote')).toBe(true);
    expect(webContentsSend).not.toHaveBeenCalled();

    service.clearSessionAttention('s-remote', 'passive', 'manual:tok-9', { fromRemote: true });
    expect(onClear).toHaveBeenLastCalledWith('s-remote', 'passive', 'manual:tok-9', { fromRemote: true });
    expect(service.hasSessionAttention('s-remote')).toBe(false);
    expect(webContentsSend).toHaveBeenCalledWith(service.SESSION_ATTENTION_CLEARED_CHANNEL, {
      sessionId: 's-remote',
      intent: 'passive',
      completionToken: 'manual:tok-9',
      fromRemote: true,
    });
  });
});

it('confirms a remote read only for the completion batch it actually cleared, and only when asked', async () => {
  const confirm = vi.fn<() => { cleared: boolean; completionToken?: string }>(() => ({ cleared: true, completionToken: 'batch-2' }));
  await freshService('darwin', { onSessionAttentionCleared: confirm });
  const channel = 'notification:clear-session-attention';
  const { runDeviceLinkInvokeContext } = await import('../device-link/invoke-context.js');
  const remote = (token: string | undefined, ...rest: unknown[]) => runDeviceLinkInvokeContext(
    { channel, controllerDeviceId: 'controller' },
    async () => registeredHandlers.get(channel)!({}, 's1', 'passive', token, ...rest),
  );
  const asked = { reportCleared: true };
  await expect(remote('batch-2', asked)).resolves.toEqual({ cleared: true });
  await expect(remote('batch-2')).resolves.toBeUndefined();
  await expect(remote(undefined, asked)).resolves.toBeUndefined();
  confirm.mockReturnValueOnce({ cleared: false });
  await expect(remote('batch-1', asked)).resolves.toEqual({ cleared: false });
  confirm.mockReturnValueOnce({ cleared: true });
  await expect(remote('batch-2', asked)).resolves.toEqual({ cleared: false });
  confirm.mockReturnValueOnce({ cleared: true, completionToken: 'batch-3' });
  await expect(remote('batch-2', asked)).resolves.toEqual({ cleared: false });
});

it('retires Windows completions only after a trusted local read succeeds', async () => {
  const dismiss = vi.fn();
  const confirm = vi.fn(() => ({ cleared: true }));
  await freshService('win32', { onSessionAttentionCleared: confirm, dismissReadCompletions: dismiss });
  windowFocused = true;
  const channel = 'notification:clear-session-attention';
  const clear = (options?: { dismissReadCompletions?: boolean }) =>
    registeredHandlers.get(channel)!({ sender: mainWebContents }, 'local', 'passive', undefined, options);
  const { runDeviceLinkInvokeContext } = await import('../device-link/invoke-context.js');
  await runDeviceLinkInvokeContext(
    { channel, controllerDeviceId: 'phone' },
    () => clear({ dismissReadCompletions: true }),
  );
  confirm.mockReturnValueOnce({ cleared: false });
  await clear({ dismissReadCompletions: true });
  assertTrustedAppRendererEvent.mockImplementationOnce(() => { throw new Error('untrusted'); });
  await expect(clear({ dismissReadCompletions: true })).rejects.toThrow('untrusted');
  await clear();
  expect(dismiss).not.toHaveBeenCalled();
  await clear({ dismissReadCompletions: true });
  expect(dismiss).toHaveBeenCalledExactlyOnceWith('local');
});

it('keeps Windows completions on background passive clears until the sender regains focus', async () => {
  const dismiss = vi.fn();
  const confirm = vi.fn(() => ({ cleared: true }));
  await freshService('win32', { onSessionAttentionCleared: confirm, dismissReadCompletions: dismiss });
  const clear = registeredHandlers.get('notification:clear-session-attention')!;
  await clear({ sender: mainWebContents }, 'shown', 'passive', undefined, { dismissReadCompletions: true });
  expect(confirm).toHaveBeenCalledWith('shown', 'passive');
  expect(dismiss).not.toHaveBeenCalled();
  windowFocused = true;
  await clear({ sender: mainWebContents }, 'shown', 'passive', undefined, { dismissReadCompletions: true });
  expect(dismiss).toHaveBeenCalledExactlyOnceWith('shown');
});

it('keeps unread Windows completions when automatic explicit clears run even while the window is focused', async () => {
  const dismiss = vi.fn();
  const confirm = vi.fn(() => ({ cleared: true }));
  await freshService('win32', { onSessionAttentionCleared: confirm, dismissReadCompletions: dismiss });
  const clear = registeredHandlers.get('notification:clear-session-attention')!;
  await clear({ sender: mainWebContents }, 'unread-error-session', 'explicit');
  expect(confirm).toHaveBeenCalledWith('unread-error-session', 'explicit');
  expect(dismiss).not.toHaveBeenCalled();
  windowFocused = true;
  await clear({ sender: mainWebContents }, 'unread-error-session', 'explicit');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(dismiss).not.toHaveBeenCalled();
  await clear({ sender: mainWebContents }, 'unread-error-session', 'explicit', undefined, { dismissReadCompletions: false });
  expect(dismiss).not.toHaveBeenCalled();
  await clear({ sender: mainWebContents }, 'unread-error-session', 'explicit', undefined, 'dismiss');
  expect(dismiss).not.toHaveBeenCalled();
});
