import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isLinuxStatusNotifierAvailable,
  probeLinuxStatusNotifierWatcher,
  resetLinuxStatusNotifierCacheForTest, linuxSessionHasXEmbedTrayFallback } from '../linuxStatusNotifier';

// 依据：B6 要求仅在检测到 org.kde.StatusNotifierWatcher 时启用 Linux 托盘与额度卡片，
// 且外部命令只能走固定绝对路径（禁止 PATH 查找）。覆盖缺口：此前无任何 SNW 探测实现与测试。
// 最小失败输入：gdbus 返回 (true,)/(false,)、IsStatusNotifierHostRegistered 为 false，以及 gdbus ENOENT 回退 busctl/dbus-send。
// tier: unit。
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

    // Review (#14381): dbus-send fallback must also reject when IsStatusNotifierHostRegistered is false.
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
});

// Production entry: linuxSessionHasXEmbedTrayFallback, used as the Linux tray host gate.
// Basis: on X11 Electron falls back to the XEmbed tray without a StatusNotifierWatcher,
// so gating X11 on the watcher would remove a tray icon users already have.
// Tier: unit.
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
