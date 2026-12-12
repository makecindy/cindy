import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/app/Cindy' },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import {
  DEFAULT_WAYLAND_VOICE_PREFERRED_TRIGGER,
  formatWaylandTriggerDescription,
  resolveWaylandVoicePreferredTrigger,
  voiceShortcutToXdgPreferredTrigger,
} from '../../../shared/waylandGlobalShortcuts.js';
import {
  buildWaylandHelperEnv,
  isHyprlandWaylandSession,
  isWaylandGlobalShortcutsEnvironment,
  resolveLinuxPortalAppId,
  toUnavailableReason,
  WaylandGlobalShortcutsService,
} from '../WaylandGlobalShortcutsService.js';

function createFakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: string[] = [];
  const origWrite = stdin.write.bind(stdin);
  stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    written.push(Buffer.from(chunk).toString('utf8'));
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stdin.write;
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    kill: vi.fn(() => {
      child.exitCode = 0;
    }),
  });
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    raw: child,
    stdout,
    written,
  };
}

describe('WaylandGlobalShortcutsService', () => {
  it('converts VoiceInputShortcut to XDG preferred_trigger format and replaces default/Alt+Space with CTRL+ALT+space', () => {
    expect(DEFAULT_WAYLAND_VOICE_PREFERRED_TRIGGER).toBe('CTRL+ALT+space');
    expect(
      voiceShortcutToXdgPreferredTrigger({
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { ctrl: true, alt: false, shift: false, meta: true, fn: false },
      }),
    ).toBe('CTRL+LOGO+space');
    expect(
      voiceShortcutToXdgPreferredTrigger({
        trigger: 'keyboard',
        code: 'F16',
        key: 'F16',
        modifiers: { ctrl: false, alt: false, shift: false, meta: false, fn: false },
      }),
    ).toBe('F16');
    expect(
      voiceShortcutToXdgPreferredTrigger({
        trigger: 'modifier',
        code: 'AltRight',
        key: 'Alt',
        modifiers: { ctrl: false, alt: true, shift: false, meta: false, fn: false },
      }),
    ).toBeNull();

    expect(resolveWaylandVoicePreferredTrigger(null)).toBe('CTRL+ALT+space');
    expect(resolveWaylandVoicePreferredTrigger(undefined)).toBe('CTRL+ALT+space');
    expect(
      resolveWaylandVoicePreferredTrigger({
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { ctrl: false, alt: true, shift: false, meta: false, fn: false },
      }),
    ).toBe('CTRL+ALT+space');
    expect(
      resolveWaylandVoicePreferredTrigger({
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { ctrl: true, alt: false, shift: true, meta: false, fn: false },
      }),
    ).toBe('CTRL+SHIFT+space');
    expect(
      resolveWaylandVoicePreferredTrigger({
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { ctrl: false, alt: true, shift: true, meta: false, fn: false },
      }),
    ).toBe('ALT+SHIFT+space');
    expect(
      resolveWaylandVoicePreferredTrigger({
        trigger: 'modifier',
        code: 'AltRight',
        key: 'Alt',
        modifiers: { ctrl: false, alt: true, shift: false, meta: false, fn: false },
      }),
    ).toBe('CTRL+ALT+space');
  });

  it('resolves Linux portal app_id consistently with deb and unpackaged builds', () => {
    const debResolve = (links: Record<string, string>) => (target: string) => {
      if (target in links) return links[target]!;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };

    expect(
      resolveLinuxPortalAppId({
        isPackaged: true,
        exePath: '/usr/lib/cindy/Cindy',
        home: '/home/alice',
        uid: 1000,
        region: 'global',
        resolveRealpath: debResolve({
          '/usr/lib/cindy/Cindy': '/usr/lib/cindy/Cindy',
          '/usr/bin/cindy': '/usr/lib/cindy/Cindy',
        }),
      }),
    ).toBe('cindy');

    expect(
      resolveLinuxPortalAppId({
        isPackaged: true,
        exePath: '/usr/lib/cindydev/CindyDev',
        home: '/home/alice',
        uid: 1000,
        region: 'dev',
        resolveRealpath: debResolve({
          '/usr/lib/cindydev/CindyDev': '/usr/lib/cindydev/CindyDev',
          '/usr/bin/cindydev': '/usr/lib/cindydev/CindyDev',
        }),
      }),
    ).toBe('cindydev');

    expect(resolveLinuxPortalAppId({ isPackaged: false, region: 'global' })).toBe('cindy');
    expect(resolveLinuxPortalAppId({ isPackaged: false, region: 'cn' })).toBe('cindy');
    expect(resolveLinuxPortalAppId({ isPackaged: false, region: 'dev' })).toBe('cindydev');
  });

  // 用户安装识别依赖 Linux 的相对符号链接、readlink 结果和文件 uid；Windows 上 Node 会把
  // 链接目标写成反斜杠且没有 uid 语义，与 linuxInstallation.test.ts 的真实文件系统用例同样不在 win32 跑。
  it.skipIf(process.platform === 'win32')('resolves the per-prefix portal app_id for a real Linux user install', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-portal-appid-'));
    try {
      const prefix = path.join(tmpHome, '.local', 'opt', 'cindy');
      const releaseDir = path.join(prefix, 'releases', '0.1.174');
      fs.mkdirSync(releaseDir, { recursive: true });
      const exePath = path.join(releaseDir, 'Cindy');
      fs.writeFileSync(exePath, '');
      fs.writeFileSync(path.join(prefix, '.cindy-user-install'), 'cindy-user-install-v1:global\n');
      fs.symlinkSync('releases/0.1.174', path.join(prefix, 'current'));
      const uid = process.getuid ? process.getuid() : 0;
      const resolved = resolveLinuxPortalAppId({
        isPackaged: true,
        exePath,
        home: tmpHome,
        uid,
        region: 'global',
      });
      expect(resolved).toMatch(/^com\.xd\.cindy\.user\.h[0-9a-f]{16}$/);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('detects Hyprland Wayland sessions accurately', () => {
    expect(
      isHyprlandWaylandSession('linux', {
        WAYLAND_DISPLAY: 'wayland-1',
        XDG_CURRENT_DESKTOP: 'Hyprland',
      }),
    ).toBe(true);
    expect(
      isHyprlandWaylandSession('linux', {
        WAYLAND_DISPLAY: 'wayland-1',
        XDG_CURRENT_DESKTOP: 'wlroots:Hyprland',
      }),
    ).toBe(true);
    expect(
      isHyprlandWaylandSession('linux', {
        WAYLAND_DISPLAY: 'wayland-1',
        XDG_CURRENT_DESKTOP: 'KDE',
        HYPRLAND_INSTANCE_SIGNATURE: 'stale-sig',
      }),
    ).toBe(false);
    expect(
      isHyprlandWaylandSession('linux', {
        WAYLAND_DISPLAY: 'wayland-1',
        HYPRLAND_INSTANCE_SIGNATURE: 'live-sig',
      }),
    ).toBe(true);
    expect(
      isHyprlandWaylandSession('linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'x11',
        XDG_CURRENT_DESKTOP: 'Hyprland',
      }),
    ).toBe(false);
  });

  it('does not spawn helper outside Linux Wayland', async () => {
    const spawnProcess = vi.fn();
    const x11Service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' },
      spawnProcess,
    });
    expect(x11Service.getStatus()).toEqual({
      isWayland: false,
      portalAvailable: false,
      triggers: {},
      boundShortcuts: {},
    });
    await expect(x11Service.start()).resolves.toBe(false);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('reports portalAvailable=false when GlobalShortcuts portal is absent (e.g. GNOME 46)', async () => {
    const fake = createFakeChild();
    const spawnProcess = vi.fn(() => fake.child);
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'GNOME' },
      resolveHelperScriptPath: () => '/app/native/linux-wayland-shortcuts/global-shortcuts-portal.py',
      resolveAppId: () => 'cindy',
      spawnProcess,
    });

    const startPromise = service.start({
      id: 'voice-input',
      description: 'Voice Input',
      preferredTrigger: 'CTRL+ALT+space',
    });
    expect(spawnProcess).toHaveBeenCalledWith('/usr/bin/python3', [
      '-I',
      '-B',
      '/app/native/linux-wayland-shortcuts/global-shortcuts-portal.py',
      '--app-id',
      'cindy',
      '--startup-description',
      'Voice Input',
      '--startup-preferred-trigger',
      'CTRL+ALT+space',
    ]);
    fake.stdout.write(
      JSON.stringify({ type: 'status', available: false, reason: 'portal-unavailable' }) + '\n',
    );
    await expect(startPromise).resolves.toBe(false);
    expect(service.getStatus()).toEqual({
      isWayland: true,
      portalAvailable: false,
      triggers: {},
      boundShortcuts: {},
      unavailableReason: 'portal-unavailable',
      isHyprland: false,
      appId: 'cindy',
    });
    const cfg = await service.configureShortcuts([
      { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
    ]);
    expect(cfg).toEqual({
      ok: false,
      status: {
        isWayland: true,
        portalAvailable: false,
        triggers: {},
        boundShortcuts: {},
        unavailableReason: 'portal-unavailable',
        isHyprland: false,
        appId: 'cindy',
      },
    });
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('preserves unavailableReason=app-id-required even after the helper exits with code 0', async () => {
    const fake = createFakeChild();
    const spawnProcess = vi.fn(() => fake.child);
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' },
      resolveHelperScriptPath: () => '/opt/portal.py',
      resolveAppId: () => 'cindy',
      spawnProcess,
    });

    const startPromise = service.start();
    fake.stdout.write(
      JSON.stringify({ type: 'status', available: false, reason: 'app-id-required' }) + '\n',
    );
    fake.raw.exitCode = 0;
    fake.raw.emit('exit', 0, null);
    await expect(startPromise).resolves.toBe(false);
    expect(service.getStatus()).toEqual({
      isWayland: true,
      portalAvailable: false,
      triggers: {},
      boundShortcuts: {},
      unavailableReason: 'app-id-required',
      isHyprland: false,
      appId: 'cindy',
    });
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('maps gi-unavailable to helper-dependency-missing and preserves it after helper exits', async () => {
    expect(toUnavailableReason('gi-unavailable')).toBe('helper-dependency-missing');
    expect(toUnavailableReason('app-id-required')).toBe('app-id-required');
    expect(toUnavailableReason('portal-unavailable')).toBe('portal-unavailable');
    expect(toUnavailableReason('unexpected-reason')).toBe('portal-unavailable');
    expect(toUnavailableReason(undefined)).toBe('portal-unavailable');

    const fake = createFakeChild();
    const spawnProcess = vi.fn(() => fake.child);
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' },
      resolveHelperScriptPath: () => '/opt/portal.py',
      resolveAppId: () => 'cindy',
      spawnProcess,
    });

    const startPromise = service.start();
    fake.stdout.write(
      JSON.stringify({ type: 'status', available: false, reason: 'gi-unavailable' }) + '\n',
    );
    fake.raw.exitCode = 0;
    fake.raw.emit('exit', 0, null);
    await expect(startPromise).resolves.toBe(false);
    expect(service.getStatus()).toEqual({
      isWayland: true,
      portalAvailable: false,
      triggers: {},
      boundShortcuts: {},
      unavailableReason: 'helper-dependency-missing',
      isHyprland: false,
      appId: 'cindy',
    });
    await expect(
      service.configureShortcuts([{ id: 'voice-input', description: 'Voice' }]),
    ).resolves.toEqual({
      ok: false,
      status: {
        isWayland: true,
        portalAvailable: false,
        triggers: {},
        boundShortcuts: {},
        unavailableReason: 'helper-dependency-missing',
        isHyprland: false,
        appId: 'cindy',
      },
    });
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('passes --auto-bind-empty on Hyprland and marks boundShortcuts when triggerDescription is empty', async () => {
    const fake = createFakeChild();
    const spawnProcess = vi.fn(() => fake.child);
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: {
        WAYLAND_DISPLAY: 'wayland-1',
        XDG_SESSION_TYPE: 'wayland',
        XDG_CURRENT_DESKTOP: 'Hyprland',
      },
      resolveHelperScriptPath: () => '/opt/portal.py',
      resolveAppId: () => 'cindy',
      spawnProcess,
    });

    const startPromise = service.start({
      id: 'voice-input',
      description: 'Voice Input',
      preferredTrigger: 'CTRL+ALT+space',
    });
    expect(spawnProcess).toHaveBeenCalledWith('/usr/bin/python3', [
      '-I',
      '-B',
      '/opt/portal.py',
      '--app-id',
      'cindy',
      '--startup-description',
      'Voice Input',
      '--startup-preferred-trigger',
      'CTRL+ALT+space',
      '--auto-bind-empty',
    ]);

    fake.stdout.write(
      JSON.stringify({
        type: 'ready',
        available: true,
        version: 1,
        shortcuts: [{ id: 'voice-input', description: 'Voice Input', triggerDescription: '' }],
      }) + '\n',
    );
    await expect(startPromise).resolves.toBe(true);
    expect(service.getStatus()).toEqual({
      isWayland: true,
      portalAvailable: true,
      triggers: {},
      boundShortcuts: { 'voice-input': true },
      isHyprland: true,
      appId: 'cindy',
    });
  });

  it('binds voice-input, dispatches Activated/Deactivated, ignores non-allowlisted IDs, updates on ShortcutsChanged, and closes cleanly', async () => {
    const fake = createFakeChild();
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' },
      resolveHelperScriptPath: () => '/opt/portal.py',
      resolveAppId: () => 'cindy',
      spawnProcess: () => fake.child,
    });

    const statuses: Array<{ portalAvailable: boolean; triggers: Record<string, string | undefined> }> = [];
    service.subscribeStatus((status) => statuses.push(status));

    const voiceActivated = vi.fn();
    const voiceDeactivated = vi.fn();
    service.registerShortcutHandler('voice-input', {
      onActivated: voiceActivated,
      onDeactivated: voiceDeactivated,
    });

    const startPromise = service.start();
    fake.stdout.write(
      JSON.stringify({
        type: 'ready',
        available: true,
        version: 1,
        shortcuts: [
          {
            id: 'region-screenshot',
            description: 'Screenshot',
            triggerDescription: 'Alt+Shift+A',
          },
          {
            id: 'voice-input',
            description: 'Voice',
            triggerDescription: 'Ctrl+Alt+Space',
          },
        ],
      }) + '\n',
    );
    await expect(startPromise).resolves.toBe(true);
    expect(service.getStatus()).toEqual({
      isWayland: true,
      portalAvailable: true,
      triggers: { 'voice-input': 'Ctrl+Alt+Space' },
      boundShortcuts: { 'voice-input': true },
      isHyprland: false,
      appId: 'cindy',
    });

    const bindPromise = service.configureShortcuts([
      { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
    ]);
    await Promise.resolve();
    const req = JSON.parse(fake.written[0]);
    expect(req).toMatchObject({
      op: 'bind',
      shortcuts: [
        { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
      ],
    });
    fake.stdout.write(
      JSON.stringify({
        id: req.id,
        ok: true,
        shortcuts: [
          { id: 'voice-input', description: 'Voice', triggerDescription: 'Ctrl+Alt+Space' },
        ],
      }) + '\n',
    );
    await expect(bindPromise).resolves.toEqual({
      ok: true,
      status: {
        isWayland: true,
        portalAvailable: true,
        triggers: {
          'voice-input': 'Ctrl+Alt+Space',
        },
        boundShortcuts: { 'voice-input': true },
        isHyprland: false,
        appId: 'cindy',
      },
    });

    fake.stdout.write(JSON.stringify({ type: 'activated', id: 'region-screenshot', timestamp: 11 }) + '\n');
    fake.stdout.write(JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 22 }) + '\n');
    fake.stdout.write(JSON.stringify({ type: 'deactivated', id: 'voice-input', timestamp: 800 }) + '\n');
    expect(voiceActivated).toHaveBeenCalledTimes(1);
    expect(voiceActivated).toHaveBeenCalledWith(22);
    expect(voiceDeactivated).toHaveBeenCalledWith(800);

    fake.stdout.write(
      JSON.stringify({
        type: 'shortcuts-changed',
        shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'F16' }],
      }) + '\n',
    );
    expect(service.getStatus().triggers).toEqual({ 'voice-input': 'F16' });
    expect(statuses.length).toBeGreaterThanOrEqual(2);

    service.stop();
    expect(JSON.parse(fake.written.at(-1)!)).toMatchObject({ op: 'close' });
  });

  it('kills a hung helper on startup timeout and does not respawn afterward', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeChild();
      const spawnProcess = vi.fn(() => fake.child);
      const service = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        spawnProcess,
      });

      const startPromise = service.start();
      await vi.advanceTimersByTimeAsync(15_500);
      await expect(startPromise).resolves.toBe(false);
      expect(fake.raw.kill).toHaveBeenCalledWith('SIGTERM');

      await expect(service.start()).resolves.toBe(false);
      await expect(
        service.configureShortcuts([{ id: 'voice-input', description: 'Voice' }]),
      ).resolves.toEqual({
        ok: false,
        status: {
          isWayland: true,
          portalAvailable: false,
          triggers: {},
          boundShortcuts: {},
          unavailableReason: 'portal-unavailable',
          isHyprland: false,
          appId: 'cindy',
        },
      });
      expect(spawnProcess).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives stop() a grace window for Session.Close, skips kill on clean exit, and escalates to SIGTERM then SIGKILL on hang', () => {
    vi.useFakeTimers();
    try {
      const clean = createFakeChild();
      const cleanService = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        spawnProcess: () => clean.child,
      });
      void cleanService.start();
      clean.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 2, shortcuts: [] }) + '\n');

      cleanService.stop();
      expect(JSON.parse(clean.written.at(-1)!)).toMatchObject({ op: 'close' });
      expect(clean.raw.kill).not.toHaveBeenCalled();
      clean.raw.exitCode = 0;
      clean.raw.emit('exit', 0, null);
      vi.advanceTimersByTime(3_000);
      expect(clean.raw.kill).not.toHaveBeenCalled();

      const hung = createFakeChild();
      hung.raw.kill = vi.fn();
      const hungService = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        spawnProcess: () => hung.child,
      });
      void hungService.start();
      hung.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 1, shortcuts: [] }) + '\n');

      hungService.stop();
      expect(hung.raw.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      expect(hung.raw.kill).toHaveBeenCalledWith('SIGTERM');
      vi.advanceTimersByTime(2_100);
      expect(hung.raw.kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('interrupts active hold state on portal disconnect/restart and reconnects with the same startup flags', async () => {
    vi.useFakeTimers();
    try {
      const first = createFakeChild();
      const second = createFakeChild();
      const spawnProcess = vi
        .fn<(command: string, args: string[]) => ChildProcessWithoutNullStreams>()
        .mockReturnValueOnce(first.child)
        .mockReturnValueOnce(second.child);
      const service = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: {
          WAYLAND_DISPLAY: 'wayland-0',
          XDG_SESSION_TYPE: 'wayland',
          XDG_CURRENT_DESKTOP: 'Hyprland',
        },
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        spawnProcess,
      });
      const onActivated = vi.fn();
      const onDeactivated = vi.fn();
      const onInterrupted = vi.fn();
      service.registerShortcutHandler('voice-input', { onActivated, onDeactivated, onInterrupted });

      const p1 = service.start({
        id: 'voice-input',
        description: 'Voice Input',
        preferredTrigger: 'CTRL+ALT+space',
      });
      first.stdout.write(
        JSON.stringify({
          type: 'ready',
          available: true,
          version: 1,
          shortcuts: [{ id: 'voice-input', description: 'Voice Input', triggerDescription: '' }],
        }) + '\n',
      );
      await expect(p1).resolves.toBe(true);

      first.stdout.write(JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 100 }) + '\n');
      expect(onActivated).toHaveBeenCalledTimes(1);

      first.stdout.write(
        JSON.stringify({ type: 'status', available: false, reason: 'portal-restarted' }) + '\n',
      );
      first.raw.exitCode = 0;
      first.raw.emit('exit', 0, null);

      expect(onInterrupted).toHaveBeenCalledTimes(1);
      expect(onInterrupted).toHaveBeenCalledWith('portal-restarted');
      expect(service.getStatus()).toEqual({
        isWayland: true,
        portalAvailable: false,
        triggers: {},
        boundShortcuts: {},
        unavailableReason: 'portal-unavailable',
        isHyprland: true,
        appId: 'cindy',
      });

      await vi.advanceTimersByTimeAsync(1_600);
      expect(spawnProcess).toHaveBeenCalledTimes(2);
      expect(spawnProcess.mock.calls[1]).toEqual(spawnProcess.mock.calls[0]);
      second.stdout.write(
        JSON.stringify({
          type: 'ready',
          available: true,
          version: 1,
          shortcuts: [{ id: 'voice-input', description: 'Voice Input', triggerDescription: '' }],
        }) + '\n',
      );
      expect(service.getStatus()).toEqual({
        isWayland: true,
        portalAvailable: true,
        triggers: {},
        boundShortcuts: { 'voice-input': true },
        isHyprland: true,
        appId: 'cindy',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes Wayland session detection with XDG_CURRENT_DESKTOP and allowlists helper env', () => {
    expect(
      isWaylandGlobalShortcutsEnvironment('linux', { XDG_SESSION_TYPE: ' Wayland ', XDG_CURRENT_DESKTOP: 'KDE' }),
    ).toBe(true);
    expect(
      isWaylandGlobalShortcutsEnvironment('linux', { WAYLAND_SOCKET: '3', XDG_CURRENT_DESKTOP: 'Hyprland' }),
    ).toBe(true);
    expect(
      isWaylandGlobalShortcutsEnvironment('linux', { XWAYLAND_DISPLAY: ':0', DISPLAY: ':0' }),
    ).toBe(true);
    expect(
      isWaylandGlobalShortcutsEnvironment('linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'x11',
        WAYLAND_DISPLAY: '   ',
        XDG_CURRENT_DESKTOP: 'KDE',
      }),
    ).toBe(false);
    expect(
      isWaylandGlobalShortcutsEnvironment('linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'x11',
        XDG_CURRENT_DESKTOP: 'Hyprland',
      }),
    ).toBe(false);

    const env = buildWaylandHelperEnv({
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_CURRENT_DESKTOP: 'KDE',
      XDG_SESSION_TYPE: 'wayland',
      WAYLAND_DISPLAY: 'wayland-0',
      OPENAI_API_KEY: 'sk-secret-do-not-leak',
      CINDY_ACCESS_TOKEN: 'secret-token',
    });
    expect(env.XDG_CURRENT_DESKTOP).toBe('KDE');
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1000/bus');
    expect(env.WAYLAND_DISPLAY).toBe('wayland-0');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CINDY_ACCESS_TOKEN).toBeUndefined();
  });

  it('ignores repeated Activated events until Deactivated and clears pressed state on session-closed, rebind, and system release', async () => {
    vi.useFakeTimers();
    try {
      const first = createFakeChild();
      const second = createFakeChild();
      const spawnProcess = vi
        .fn<(command: string, args: string[]) => ChildProcessWithoutNullStreams>()
        .mockReturnValueOnce(first.child)
        .mockReturnValueOnce(second.child);
      const service = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'GNOME' },
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        spawnProcess,
      });
      const onActivated = vi.fn();
      const onDeactivated = vi.fn();
      const onInterrupted = vi.fn();
      service.registerShortcutHandler('voice-input', { onActivated, onDeactivated, onInterrupted });

      const p1 = service.start();
      first.stdout.write(
        JSON.stringify({
          type: 'ready',
          available: true,
          version: 2,
          shortcuts: [{ id: 'voice-input', description: 'Voice Input', triggerDescription: 'Press <Control><Alt>space' }],
        }) + '\n',
      );
      await expect(p1).resolves.toBe(true);

      for (let i = 0; i < 15; i += 1) {
        first.stdout.write(
          JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 1000 + i * 30 }) + '\n',
        );
      }
      expect(onActivated).toHaveBeenCalledTimes(1);
      expect(onActivated).toHaveBeenCalledWith(1000);
      expect(onDeactivated).not.toHaveBeenCalled();

      first.stdout.write(JSON.stringify({ type: 'deactivated', id: 'voice-input', timestamp: 2500 }) + '\n');
      first.stdout.write(JSON.stringify({ type: 'deactivated', id: 'voice-input', timestamp: 2550 }) + '\n');
      expect(onDeactivated).toHaveBeenCalledTimes(1);
      expect(onDeactivated).toHaveBeenCalledWith(2500);

      onActivated.mockClear();
      onDeactivated.mockClear();
      onInterrupted.mockClear();

      first.stdout.write(JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 3000 }) + '\n');
      expect(onActivated).toHaveBeenCalledTimes(1);
      first.stdout.write(JSON.stringify({ type: 'status', available: false, reason: 'session-closed' }) + '\n');
      first.raw.exitCode = 0;
      first.raw.emit('exit', 0, null);
      expect(onInterrupted).toHaveBeenCalledTimes(1);
      expect(onInterrupted).toHaveBeenCalledWith('session-closed');

      await vi.advanceTimersByTimeAsync(1_600);
      second.stdout.write(
        JSON.stringify({
          type: 'ready',
          available: true,
          version: 2,
          shortcuts: [{ id: 'voice-input', description: 'Voice Input', triggerDescription: 'Press <Control><Alt>space' }],
        }) + '\n',
      );
      second.stdout.write(JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 5000 }) + '\n');
      expect(onActivated).toHaveBeenCalledTimes(2);
      expect(onActivated).toHaveBeenLastCalledWith(5000);

      const bindPromise = service.configureShortcuts([
        { id: 'voice-input', description: 'Voice Input', preferredTrigger: 'CTRL+ALT+space' },
      ]);
      await Promise.resolve();
      expect(onInterrupted).toHaveBeenCalledTimes(2);
      expect(onInterrupted).toHaveBeenLastCalledWith('rebind');
      const req = JSON.parse(second.written[0]);
      second.stdout.write(
        JSON.stringify({
          id: req.id,
          ok: true,
          shortcuts: [{ id: 'voice-input', description: 'Voice Input', triggerDescription: 'Press <Control><Alt>space' }],
        }) + '\n',
      );
      await expect(bindPromise).resolves.toMatchObject({ ok: true });

      second.stdout.write(JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 6000 }) + '\n');
      expect(onActivated).toHaveBeenCalledTimes(3);
      service.clearActiveShortcuts();
      second.stdout.write(JSON.stringify({ type: 'deactivated', id: 'voice-input', timestamp: 6100 }) + '\n');
      expect(onDeactivated).not.toHaveBeenCalled();
      second.stdout.write(JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 6200 }) + '\n');
      expect(onActivated).toHaveBeenCalledTimes(4);
      second.stdout.write(JSON.stringify({ type: 'deactivated', id: 'voice-input', timestamp: 6800 }) + '\n');
      expect(onDeactivated).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats GNOME, KDE, and XDG trigger descriptions consistently while preserving unrecognized formats', () => {
    expect(formatWaylandTriggerDescription('Press <Control><Alt>space')).toBe('Ctrl + Alt + Space');
    expect(formatWaylandTriggerDescription('<Control><Shift>v')).toBe('Ctrl + Shift + V');
    expect(formatWaylandTriggerDescription('Press <Primary><Alt>Return')).toBe('Ctrl + Alt + Enter');
    expect(formatWaylandTriggerDescription('Press <Super>space')).toBe('Meta + Space');
    expect(formatWaylandTriggerDescription('Press <Mod1><Mod4>Up')).toBe('Alt + Meta + ↑');
    expect(formatWaylandTriggerDescription('Press F16')).toBe('F16');
    expect(formatWaylandTriggerDescription('Ctrl+Alt+Space')).toBe('Ctrl + Alt + Space');
    expect(formatWaylandTriggerDescription('CTRL+ALT+space')).toBe('Ctrl + Alt + Space');
    expect(formatWaylandTriggerDescription('Meta+V')).toBe('Meta + V');
    expect(formatWaylandTriggerDescription('Press <UnknownMod>space')).toBe('Press <UnknownMod>space');
    expect(formatWaylandTriggerDescription('Press <Control>XF86AudioMicMute')).toBe(
      'Press <Control>XF86AudioMicMute',
    );
    expect(formatWaylandTriggerDescription('Custom three-finger gesture')).toBe('Custom three-finger gesture');
    expect(formatWaylandTriggerDescription('')).toBe('');
    expect(formatWaylandTriggerDescription(undefined)).toBe('');
  });

  it('persists GNOME portal binding locally so restart and reconnect silently auto-bind, and clears it on cancel/clear/startup-failure', async () => {
    vi.useFakeTimers();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wayland-gs-state-'));
    const stateFilePath = path.join(tmpDir, 'wayland-global-shortcuts.v1.json');
    try {
      const gnomeEnv = {
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_SESSION_TYPE: 'wayland',
        XDG_CURRENT_DESKTOP: 'GNOME',
      };

      const first = createFakeChild();
      const firstReconnect = createFakeChild();
      const spawn1 = vi
        .fn<(command: string, args: string[]) => ChildProcessWithoutNullStreams>()
        .mockReturnValueOnce(first.child)
        .mockReturnValueOnce(firstReconnect.child);
      const service1 = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: gnomeEnv,
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        resolveStateFilePath: () => stateFilePath,
        spawnProcess: spawn1,
      });

      const start1 = service1.start({
        id: 'voice-input',
        description: 'Voice',
        preferredTrigger: 'CTRL+ALT+space',
      });
      expect(spawn1.mock.calls[0]?.[1]).not.toContain('--auto-bind-empty');
      first.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 2, shortcuts: [] }) + '\n');
      await expect(start1).resolves.toBe(true);

      const cancelFirst = service1.configureShortcuts([
        { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
      ]);
      await Promise.resolve();
      const cancelReq = JSON.parse(first.written[0]);
      first.stdout.write(JSON.stringify({ id: cancelReq.id, ok: false, cancelled: true }) + '\n');
      await expect(cancelFirst).resolves.toMatchObject({ ok: false, cancelled: true });

      const bindFirst = service1.configureShortcuts([
        { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
      ]);
      await Promise.resolve();
      const bindReq = JSON.parse(first.written[1]);
      first.stdout.write(
        JSON.stringify({
          id: bindReq.id,
          ok: true,
          shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'Press <Control><Alt>space' }],
        }) + '\n',
      );
      await expect(bindFirst).resolves.toMatchObject({ ok: true });

      const cancelRebindWhileBound = service1.configureShortcuts([
        { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
      ]);
      await Promise.resolve();
      const cancelRebindReq = JSON.parse(first.written[2]);
      first.stdout.write(JSON.stringify({ id: cancelRebindReq.id, ok: false, cancelled: true }) + '\n');
      await expect(cancelRebindWhileBound).resolves.toMatchObject({ ok: false, cancelled: true });

      first.stdout.write(JSON.stringify({ type: 'status', available: false, reason: 'session-closed' }) + '\n');
      first.raw.exitCode = 0;
      first.raw.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(1_600);
      expect(spawn1).toHaveBeenCalledTimes(2);
      expect(spawn1.mock.calls[1]?.[1]).toContain('--auto-bind-empty');
      firstReconnect.stdout.write(
        JSON.stringify({
          type: 'ready',
          available: true,
          version: 2,
          shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'Press <Control><Alt>space' }],
        }) + '\n',
      );
      service1.stop();

      const second = createFakeChild();
      const spawn2 = vi.fn<(command: string, args: string[]) => ChildProcessWithoutNullStreams>(() => second.child);
      const service2 = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: gnomeEnv,
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        resolveStateFilePath: () => stateFilePath,
        spawnProcess: spawn2,
      });
      const start2 = service2.start({
        id: 'voice-input',
        description: 'Voice',
        preferredTrigger: 'CTRL+ALT+space',
      });
      expect(spawn2.mock.calls[0]?.[1]).toContain('--auto-bind-empty');
      second.stdout.write(
        JSON.stringify({
          type: 'ready',
          available: true,
          version: 2,
          shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'Press <Control><Alt>space' }],
        }) + '\n',
      );
      await expect(start2).resolves.toBe(true);
      expect(service2.getStatus().triggers).toEqual({ 'voice-input': 'Press <Control><Alt>space' });

      second.stdout.write(JSON.stringify({ type: 'shortcuts-changed', shortcuts: [] }) + '\n');
      service2.stop();

      const third = createFakeChild();
      const spawn3 = vi.fn<(command: string, args: string[]) => ChildProcessWithoutNullStreams>(() => third.child);
      const service3 = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: gnomeEnv,
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        resolveStateFilePath: () => stateFilePath,
        spawnProcess: spawn3,
      });
      const start3 = service3.start({
        id: 'voice-input',
        description: 'Voice',
        preferredTrigger: 'CTRL+ALT+space',
      });
      expect(spawn3.mock.calls[0]?.[1]).not.toContain('--auto-bind-empty');
      third.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 2, shortcuts: [] }) + '\n');
      await expect(start3).resolves.toBe(true);

      const rebind3 = service3.configureShortcuts([
        { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
      ]);
      await Promise.resolve();
      const req3 = JSON.parse(third.written[0]);
      third.stdout.write(
        JSON.stringify({
          id: req3.id,
          ok: true,
          shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'Press <Control><Alt>space' }],
        }) + '\n',
      );
      await expect(rebind3).resolves.toMatchObject({ ok: true });
      service3.stop();

      const fourth = createFakeChild();
      const spawn4 = vi.fn<(command: string, args: string[]) => ChildProcessWithoutNullStreams>(() => fourth.child);
      const service4 = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: gnomeEnv,
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        resolveStateFilePath: () => stateFilePath,
        spawnProcess: spawn4,
      });
      const start4 = service4.start();
      expect(spawn4.mock.calls[0]?.[1]).toContain('--auto-bind-empty');
      fourth.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 2, shortcuts: [] }) + '\n');
      await expect(start4).resolves.toBe(true);
      service4.stop();

      const fifth = createFakeChild();
      const spawn5 = vi.fn<(command: string, args: string[]) => ChildProcessWithoutNullStreams>(() => fifth.child);
      const service5 = new WaylandGlobalShortcutsService({
        platform: 'linux',
        env: gnomeEnv,
        resolveHelperScriptPath: () => '/opt/portal.py',
        resolveAppId: () => 'cindy',
        resolveStateFilePath: () => stateFilePath,
        spawnProcess: spawn5,
      });
      const start5 = service5.start();
      expect(spawn5.mock.calls[0]?.[1]).not.toContain('--auto-bind-empty');
      fifth.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 2, shortcuts: [] }) + '\n');
      await expect(start5).resolves.toBe(true);
      service5.stop();
    } finally {
      vi.useRealTimers();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cancels an in-flight configureShortcuts call immediately when a second configureShortcuts call arrives', async () => {
    const fake = createFakeChild();
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'GNOME' },
      resolveHelperScriptPath: () => '/opt/portal.py',
      resolveAppId: () => 'cindy',
      resolveStateFilePath: () => null,
      spawnProcess: () => fake.child,
    });

    const startPromise = service.start();
    fake.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 2, shortcuts: [] }) + '\n');
    await expect(startPromise).resolves.toBe(true);

    const firstPromise = service.configureShortcuts([
      { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
    ]);
    await Promise.resolve();
    expect(fake.written).toHaveLength(1);

    const secondPromise = service.configureShortcuts([
      { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
    ]);
    await expect(firstPromise).resolves.toMatchObject({ ok: false, cancelled: true });
    expect(fake.written).toHaveLength(2);

    const req2 = JSON.parse(fake.written[1]!);
    fake.stdout.write(
      JSON.stringify({
        id: req2.id,
        ok: true,
        shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'Press <Control><Alt>space' }],
      }) + '\n',
    );
    await expect(secondPromise).resolves.toMatchObject({
      ok: true,
      status: {
        triggers: { 'voice-input': 'Press <Control><Alt>space' },
        boundShortcuts: { 'voice-input': true },
      },
    });
    service.stop();
  });
});
