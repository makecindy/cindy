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
import { WaylandGlobalShortcutsService } from '../WaylandGlobalShortcutsService.js';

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

// 依据：大项 B v2 — Linux Wayland 需通过 org.freedesktop.portal.GlobalShortcuts 承载语音按住说话全局快捷键，
// 并在桌面未提供 portal（如 Ubuntu 24.04 GNOME 46）时如实报告 portalAvailable=false，不做死循环重试或调用 PATH 命令。
// 覆盖缺口：仓库原有快捷键体系仅覆盖 Electron globalShortcut 与 macOS/Windows 原生监听器，无 Wayland portal 适配与测试。
// 最小失败输入：Wayland 环境下启动 service，分别模拟 portal 缺失与完整 Bind/Activated/Deactivated/ShortcutsChanged 流程。
// tier: unit。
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
    // Subsequent configure fails cleanly without respawning.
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

    // Configure voice-input via BindShortcuts.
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

    // Non-allowlisted IDs (including region-screenshot) are ignored; voice-input signals dispatch cleanly.
    fake.stdout.write(JSON.stringify({ type: 'activated', id: 'region-screenshot', timestamp: 11 }) + '\n');
    fake.stdout.write(JSON.stringify({ type: 'activated', id: 'voice-input', timestamp: 22 }) + '\n');
    fake.stdout.write(JSON.stringify({ type: 'deactivated', id: 'voice-input', timestamp: 800 }) + '\n');
    expect(voiceActivated).toHaveBeenCalledTimes(1);
    expect(voiceActivated).toHaveBeenCalledWith(22);
    expect(voiceDeactivated).toHaveBeenCalledWith(800);

    // ShortcutsChanged updates cached triggers and notifies subscribers.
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
});
