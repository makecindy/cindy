import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getLinuxStatusNotifierState,
  isLinuxStatusNotifierAvailable,
  isLinuxStatusNotifierTrayAllowed,
  linuxSessionHasXEmbedTrayFallback,
  probeLinuxStatusNotifierState,
  probeLinuxStatusNotifierWatcher,
  resetLinuxStatusNotifierCacheForTest,
} from '../linuxStatusNotifier';

describe('Linux StatusNotifierWatcher D-Bus probe', () => {
  afterEach(() => {
    resetLinuxStatusNotifierCacheForTest();
    vi.restoreAllMocks();
  });

  it('returns false without spawning on non-Linux platforms', async () => {
    const run = vi.fn();
    await expect(
      probeLinuxStatusNotifierWatcher({ platform: 'darwin', env: {}, run }),
    ).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(isLinuxStatusNotifierAvailable()).toBe(false);
  });

  it('detects active StatusNotifierWatcher host via fixed-path /usr/bin/gdbus', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce('(true,)\n')
      .mockResolvedValueOnce('(<true>,)\n');

    await expect(
      probeLinuxStatusNotifierWatcher({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run,
      }),
    ).resolves.toBe(true);
    expect(isLinuxStatusNotifierAvailable()).toBe(true);
    expect(run).toHaveBeenNthCalledWith(
      1,
      '/usr/bin/gdbus',
      [
        'call',
        '--session',
        '--dest',
        'org.freedesktop.DBus',
        '--object-path',
        '/org/freedesktop/DBus',
        '--method',
        'org.freedesktop.DBus.NameHasOwner',
        'org.kde.StatusNotifierWatcher',
      ],
    );
    expect(run).toHaveBeenNthCalledWith(
      2,
      '/usr/bin/gdbus',
      [
        'call',
        '--session',
        '--dest',
        'org.kde.StatusNotifierWatcher',
        '--object-path',
        '/StatusNotifierWatcher',
        '--method',
        'org.freedesktop.DBus.Properties.Get',
        'org.kde.StatusNotifierWatcher',
        'IsStatusNotifierHostRegistered',
      ],
    );
  });

  it('returns false when StatusNotifierWatcher has no owner or no registered tray host', async () => {
    const noOwner = vi.fn().mockResolvedValueOnce('(false,)\n');
    await expect(
      probeLinuxStatusNotifierWatcher({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run: noOwner,
        forceRefresh: true,
      }),
    ).resolves.toBe(false);
    expect(noOwner).toHaveBeenCalledTimes(1);
    expect(isLinuxStatusNotifierAvailable()).toBe(false);

    const noHost = vi
      .fn()
      .mockResolvedValueOnce('(true,)\n')
      .mockResolvedValueOnce('(<false>,)\n');
    await expect(
      probeLinuxStatusNotifierWatcher({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run: noHost,
        forceRefresh: true,
      }),
    ).resolves.toBe(false);
    expect(isLinuxStatusNotifierAvailable()).toBe(false);
  });

  it('falls back to /usr/bin/busctl and /usr/bin/dbus-send when /usr/bin/gdbus is absent', async () => {
    const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
    const runBusctl = vi
      .fn()
      .mockRejectedValueOnce(enoent)
      .mockResolvedValueOnce('b true\n')
      .mockResolvedValueOnce('b true\n');
    await expect(
      probeLinuxStatusNotifierWatcher({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run: runBusctl,
        forceRefresh: true,
      }),
    ).resolves.toBe(true);
    expect(runBusctl).toHaveBeenNthCalledWith(
      2,
      '/usr/bin/busctl',
      expect.arrayContaining(['--user', 'call', 'org.freedesktop.DBus']),
    );

    const runDbusSend = vi
      .fn()
      .mockRejectedValueOnce(enoent)
      .mockRejectedValueOnce(enoent)
      .mockResolvedValueOnce('   boolean true\n')
      .mockResolvedValueOnce('   variant       boolean true\n');
    await expect(
      probeLinuxStatusNotifierWatcher({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run: runDbusSend,
        forceRefresh: true,
      }),
    ).resolves.toBe(true);
    expect(runDbusSend).toHaveBeenNthCalledWith(
      3,
      '/usr/bin/dbus-send',
      expect.arrayContaining(['--session', '--print-reply=literal', 'org.freedesktop.DBus.NameHasOwner']),
    );
    expect(runDbusSend).toHaveBeenNthCalledWith(
      4,
      '/usr/bin/dbus-send',
      [
        '--session',
        '--print-reply=literal',
        '--dest=org.kde.StatusNotifierWatcher',
        '/StatusNotifierWatcher',
        'org.freedesktop.DBus.Properties.Get',
        'string:org.kde.StatusNotifierWatcher',
        'string:IsStatusNotifierHostRegistered',
      ],
    );

    const runDbusSendNoHost = vi
      .fn()
      .mockRejectedValueOnce(enoent)
      .mockRejectedValueOnce(enoent)
      .mockResolvedValueOnce('   boolean true\n')
      .mockResolvedValueOnce('   variant       boolean false\n');
    await expect(
      probeLinuxStatusNotifierWatcher({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run: runDbusSendNoHost,
        forceRefresh: true,
      }),
    ).resolves.toBe(false);
    expect(isLinuxStatusNotifierAvailable()).toBe(false);
  });

  it('keeps owned watcher usable when IsStatusNotifierHostRegistered property call is unsupported', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce('(true,)\n')
      .mockRejectedValueOnce(new Error('UnknownProperty'));
    await expect(
      probeLinuxStatusNotifierWatcher({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run,
        forceRefresh: true,
      }),
    ).resolves.toBe(true);
  });

  it('finds D-Bus tools in other trusted system directories such as NixOS /run/current-system/sw/bin', async () => {
    const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
    const run = vi.fn(async (executable: string, args: string[]) => {
      if (executable !== '/run/current-system/sw/bin/gdbus') throw enoent;
      if (args.includes('org.freedesktop.DBus.NameHasOwner')) return '(true,)\n';
      return '(<true>,)\n';
    });

    await expect(
      probeLinuxStatusNotifierState({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run,
        forceRefresh: true,
      }),
    ).resolves.toBe('available');
    expect(getLinuxStatusNotifierState()).toBe('available');
    expect(isLinuxStatusNotifierAvailable()).toBe(true);
    expect(isLinuxStatusNotifierTrayAllowed()).toBe(true);
  });

  it('distinguishes missing probe tools (unknown) from confirmed absent tray host', async () => {
    const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
    const allMissing = vi.fn().mockRejectedValue(enoent);

    await expect(
      probeLinuxStatusNotifierState({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run: allMissing,
        forceRefresh: true,
      }),
    ).resolves.toBe('unknown');
    expect(getLinuxStatusNotifierState()).toBe('unknown');
    expect(isLinuxStatusNotifierAvailable()).toBe(false);
    expect(isLinuxStatusNotifierTrayAllowed()).toBe(true);

    const confirmedAbsent = vi.fn().mockResolvedValueOnce('(false,)\n');
    await expect(
      probeLinuxStatusNotifierState({
        platform: 'linux',
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        run: confirmedAbsent,
        forceRefresh: true,
      }),
    ).resolves.toBe('absent');
    expect(getLinuxStatusNotifierState()).toBe('absent');
    expect(isLinuxStatusNotifierAvailable()).toBe(false);
    expect(isLinuxStatusNotifierTrayAllowed()).toBe(false);
  });
});

it.each([
  [{ DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }, 'linux', true],
  [{ DISPLAY: ':0' }, 'linux', true],
  [{ DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }, 'linux', false],
  [{ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, 'linux', false],
  [{ XDG_SESSION_TYPE: 'x11' }, 'linux', false],
  [{ DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }, 'win32', false],
] as const)('X11 tray fallback for %o on %s -> %s', (env, platform, expected) => {
  expect(linuxSessionHasXEmbedTrayFallback(env as NodeJS.ProcessEnv, platform)).toBe(expected);
});
