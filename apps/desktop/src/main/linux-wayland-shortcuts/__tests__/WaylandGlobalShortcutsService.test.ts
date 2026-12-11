import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app' },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import {
  voiceShortcutToXdgPreferredTrigger,
} from '../../../shared/waylandGlobalShortcuts.js';
import {
  buildWaylandHelperEnv,
  isWaylandGlobalShortcutsEnvironment,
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
  it('converts VoiceInputShortcut to XDG preferred_trigger format', () => {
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
    });
    await expect(x11Service.start()).resolves.toBe(false);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('reports portalAvailable=false when GlobalShortcuts portal is absent (e.g. GNOME 46)', async () => {
    const fake = createFakeChild();
    const spawnProcess = vi.fn(() => fake.child);
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
      resolveHelperScriptPath: () => '/app/native/linux-wayland-shortcuts/global-shortcuts-portal.py',
      spawnProcess,
    });

    const startPromise = service.start();
    expect(spawnProcess).toHaveBeenCalledWith('/usr/bin/python3', [
      '-I',
      '-B',
      '/app/native/linux-wayland-shortcuts/global-shortcuts-portal.py',
    ]);
    fake.stdout.write(
      JSON.stringify({ type: 'status', available: false, reason: 'portal-unavailable' }) + '\n',
    );
    await expect(startPromise).resolves.toBe(false);
    expect(service.getStatus()).toEqual({
      isWayland: true,
      portalAvailable: false,
      triggers: {},
    });
    const cfg = await service.configureShortcuts([
      { id: 'voice-input', description: 'Voice', preferredTrigger: 'ALT+space' },
    ]);
    expect(cfg).toEqual({
      ok: false,
      status: { isWayland: true, portalAvailable: false, triggers: {} },
    });
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('binds voice-input, dispatches Activated/Deactivated, ignores non-allowlisted IDs, updates on ShortcutsChanged, and closes cleanly', async () => {
    const fake = createFakeChild();
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
      resolveHelperScriptPath: () => '/opt/portal.py',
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
            triggerDescription: 'Alt+Space',
          },
        ],
      }) + '\n',
    );
    await expect(startPromise).resolves.toBe(true);
    expect(service.getStatus()).toEqual({
      isWayland: true,
      portalAvailable: true,
      triggers: { 'voice-input': 'Alt+Space' },
    });

    const bindPromise = service.configureShortcuts([
      { id: 'voice-input', description: 'Voice', preferredTrigger: 'ALT+space' },
    ]);
    await Promise.resolve();
    const req = JSON.parse(fake.written[0]);
    expect(req).toMatchObject({
      op: 'bind',
      shortcuts: [
        { id: 'voice-input', description: 'Voice', preferredTrigger: 'ALT+space' },
      ],
    });
    fake.stdout.write(
      JSON.stringify({
        id: req.id,
        ok: true,
        shortcuts: [
          { id: 'voice-input', description: 'Voice', triggerDescription: 'Alt+Space' },
        ],
      }) + '\n',
    );
    await expect(bindPromise).resolves.toEqual({
      ok: true,
      status: {
        isWayland: true,
        portalAvailable: true,
        triggers: {
          'voice-input': 'Alt+Space',
        },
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
        spawnProcess,
      });

      const startPromise = service.start();
      await vi.advanceTimersByTimeAsync(10_500);
      await expect(startPromise).resolves.toBe(false);
      expect(fake.raw.kill).toHaveBeenCalledWith('SIGTERM');

      await expect(service.start()).resolves.toBe(false);
      await expect(
        service.configureShortcuts([{ id: 'voice-input', description: 'Voice' }]),
      ).resolves.toEqual({
        ok: false,
        status: { isWayland: true, portalAvailable: false, triggers: {} },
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

  it('interrupts active hold state on portal disconnect/restart and allows bounded recovery only after prior availability', async () => {
    const first = createFakeChild();
    const second = createFakeChild();
    const spawnProcess = vi
      .fn<() => ChildProcessWithoutNullStreams>()
      .mockReturnValueOnce(first.child)
      .mockReturnValueOnce(second.child);
    const service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
      resolveHelperScriptPath: () => '/opt/portal.py',
      spawnProcess,
    });
    const onActivated = vi.fn();
    const onDeactivated = vi.fn();
    const onInterrupted = vi.fn();
    service.registerShortcutHandler('voice-input', { onActivated, onDeactivated, onInterrupted });

    const p1 = service.start();
    first.stdout.write(JSON.stringify({ type: 'ready', available: true, version: 2, shortcuts: [] }) + '\n');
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
    });

    const p2 = service.start();
    second.stdout.write(
      JSON.stringify({
        type: 'ready',
        available: true,
        version: 2,
        shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'Alt+Space' }],
      }) + '\n',
    );
    await expect(p2).resolves.toBe(true);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(service.getStatus().triggers).toEqual({ 'voice-input': 'Alt+Space' });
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
});
