import './nodeHelperFixtures.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopCursor, RemoteDesktopLease } from '@cindy/device-link';
import { RemoteDesktopService } from '../remoteDesktopService.js';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import {
  buildLinuxCaptureSpawnSpec,
  buildLinuxInputCheckArgs,
  buildLinuxInputServeArgs,
  computeHyprlandInputPoint,
  detectLinuxSessionKind,
  LinuxCaptureSession,
  parseHyprlandMonitorsJson,
  parseLinuxGnomeMonitorsJson,
  parseXrandrOutputs,
  type LinuxNativeDisplay,
} from '../platform/linuxPlatform.js';
import {
  buildWindowsVideoSource,
  parseWindowsDisplaysJson,
  type WindowsNativeDisplay,
} from '../platform/windowsPlatform.js';

const FAKE_JPEG_1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64');
const FAKE_JPEG_2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x11, 0xff, 0xd9]).toString('base64');
const FAKE_CURSOR_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeLease(display: { id: string; name: string; width: number; height: number }): RemoteDesktopLease {
  return {
    lease: 'lease-test-1',
    display,
    controlling: true,
  };
}

describe('native display capture, snapshots, and input coordinate mapping', () => {
  let tmpRoot = '';

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-xplat-cap-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('parses Windows physical multi-monitor bounds (including negative origins), rejects invalid bounds, and builds windows-display source', () => {
    const displays = parseWindowsDisplaysJson(
      JSON.stringify([
        {
          id: 'display:1',
          name: 'Primary 4K',
          x: 0,
          y: 0,
          width: 3840,
          height: 2160,
          scaleFactor: 1.5,
          primary: true,
        },
        {
          id: 'display:2',
          name: 'Left Portrait',
          x: -1080,
          y: 200,
          width: 1080,
          height: 1920,
          scaleFactor: 1,
          primary: false,
        },
        { id: 'bad:0', name: 'Zero', x: 0, y: 0, width: 0, height: 1080, scaleFactor: 1 },
        { id: 'bad:huge', name: 'Huge', x: 0, y: 0, width: 99999, height: 1080, scaleFactor: 1 },
      ]),
    );

    expect(displays).toHaveLength(2);
    expect(displays[1]).toMatchObject({
      id: 'display:2',
      x: -1080,
      y: 200,
      width: 1080,
      height: 1920,
      scaleFactor: 1,
      primary: false,
    });

    for (const fps of [30, 60] as const) {
      expect(buildWindowsVideoSource(displays[0], { quality: 'hd', fps, audio: false })).toMatchObject({
        width: 3840, height: 2160, maxEdge: 3840, fps,
      });
      expect(buildWindowsVideoSource(displays[0], { quality: 'auto', fps, audio: false })).toMatchObject({
        width: 3840, height: 2160, maxEdge: 2560, fps,
      });
    }
    expect(buildWindowsVideoSource(displays[1], { quality: 'hd', fps: 30, audio: false })).toMatchObject({
      width: 1080, height: 1920, x: -1080, y: 200,
    });
    const source = buildWindowsVideoSource(
      displays[0],
      { quality: 'saver', fps: 60, audio: false },
      { cursorOverlay: true },
    );
    expect(source).toEqual({
      kind: 'windows-display',
      x: 0,
      y: 0,
      width: 3840,
      height: 2160,
      scaleFactor: 1.5,
      fps: 60,
      maxEdge: 1600,
      cursorOverlay: true,
    });
  });

  it('parses Linux X11 xrandr (multi-monitor + negative origin + headless Xvfb), GNOME Mutter, and Hyprland monitors', () => {
    expect(detectLinuxSessionKind({ DISPLAY: ':99' })).toBe('x11');
    expect(
      detectLinuxSessionKind({ WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }),
    ).toBe('gnome-wayland');
    expect(
      detectLinuxSessionKind({ WAYLAND_DISPLAY: 'wayland-1', HYPRLAND_INSTANCE_SIGNATURE: 'abc' }),
    ).toBe('hyprland');
    expect(detectLinuxSessionKind({})).toBe('unsupported');

    const x11Displays = parseXrandrOutputs([
      'Screen 0: minimum 320 x 200, current 3840 x 1080, maximum 8192 x 8192',
      'DP-1 connected primary 1920x1080+0+0 (normal) 527mm x 296mm',
      'HDMI-1 connected 1920x1080-1920+0 (normal) 527mm x 296mm',
      'BAD-1 connected 9000x1080+0+0 (normal)',
    ].join('\n'));
    expect(x11Displays).toEqual([
      {
        id: 'x11:DP-1',
        name: 'DP-1',
        x: 1920,
        y: 0,
        width: 1920,
        height: 1080,
        scale: 1,
        sessionKind: 'x11',
        captureOutput: 'x11:1920,0,1920,1080',
      },
      {
        id: 'x11:HDMI-1',
        name: 'HDMI-1',
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        scale: 1,
        sessionKind: 'x11',
        captureOutput: 'x11:0,0,1920,1080',
      },
    ]);

    const xvfb = parseXrandrOutputs('Screen 0: minimum 1 x 1, current 1280 x 720, maximum 8192 x 8192\n');
    expect(xvfb).toHaveLength(1);
    expect(xvfb[0]).toMatchObject({
      id: 'x11:screen0',
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
      captureOutput: 'x11:0,0,1280,720',
    });

    const gnome = parseLinuxGnomeMonitorsJson(
      JSON.stringify([{ id: 'DP-2', name: 'Studio', x: 0, y: 0, width: 2560, height: 1440, scale: 2 }]),
    );
    expect(gnome).toHaveLength(1);
    expect(gnome[0]).toMatchObject({
      id: 'gnome:DP-2',
      gnomeConnector: 'DP-2',
      captureOutput: 'gnome:DP-2',
      scale: 2,
    });
    expect(buildLinuxInputCheckArgs('gnome-wayland')).toEqual(['--gnome', '--check']);
    expect(buildLinuxInputServeArgs(gnome[0])).toEqual(['--gnome', 'DP-2']);

    const hypr = parseHyprlandMonitorsJson(
      JSON.stringify([
        { name: 'DP-1', x: -1080, y: 0, width: 1920, height: 1080, scale: 1, transform: 1 },
        { name: 'HDMI-A-1', x: 0, y: 0, width: 3840, height: 2160, scale: 2, transform: 0 },
      ]),
    );
    expect(hypr).toHaveLength(2);
    expect(hypr[0]).toMatchObject({ id: 'hyprland:DP-1', width: 1080, height: 1920 });
    expect(hypr[1]).toMatchObject({ id: 'hyprland:HDMI-A-1', width: 1920, height: 1080 });
    const mapped = computeHyprlandInputPoint(hypr, 'hyprland:HDMI-A-1', 0.5, 0.5);
    expect(mapped).not.toBeNull();
    expect(mapped!.x).toBeCloseTo((1080 + 0.5 * 1919) / 3000, 4);
    expect(mapped!.y).toBeCloseTo((0.5 * 1079) / 1920, 4);
    expect(buildLinuxInputCheckArgs('hyprland')).toEqual(['--check']);
    expect(buildLinuxInputServeArgs(hypr[0])).toEqual([]);
  });

  it('wires Windows adapter listDisplays, resolveVideoSource, readFrame, fail-closed checks, and physical-coordinate input', async () => {
    const mediaScript = path.join(tmpRoot, 'fake-win-media.fixture.cjs');
    await fs.writeFile(
      mediaScript,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--list-displays') {
  process.stdout.write(JSON.stringify([
    { id: 'display:1', name: 'Primary', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, primary: true },
    { id: 'display:2', name: 'Left', x: -1920, y: 100, width: 1920, height: 1080, scaleFactor: 1, primary: false }
  ]) + '\\n');
  process.exit(0);
}
if (args[0] === '--snapshot') {
  if (args.includes('--cursor-overlay')) {
    process.stdout.write(JSON.stringify({
      jpeg: ${JSON.stringify(FAKE_JPEG_1)},
      cursor: { x: 0.25, y: 0.75, width: 16, height: 16, hotX: 1, hotY: 1, png: ${JSON.stringify(FAKE_CURSOR_PNG)}, visible: true, shape: 'arrow' }
    }) + '\\n');
  } else {
    process.stdout.write(${JSON.stringify(FAKE_JPEG_1)} + '\\n');
  }
  process.exit(0);
}
process.exit(2);
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const inputLog = path.join(tmpRoot, 'win-input.jsonl');
    const inputScript = path.join(tmpRoot, 'fake-win-input.fixture.cjs');
    await fs.writeFile(
      inputScript,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(inputLog)}, line + '\\n');
  process.stdout.write('ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const adapter = createDefaultPlatformAdapter({
      platform: 'win32',
      mediaBinaryPath: mediaScript,
      inputBinaryPath: inputScript,
    });

    const displays = await adapter.listDisplays();
    expect(displays).toEqual([
      { id: 'display:1', name: 'Primary', width: 1920, height: 1080 },
      { id: 'display:2', name: 'Left', width: 1920, height: 1080 },
    ]);

    const videoSource = await adapter.resolveVideoSource!(
      makeLease(displays[1]),
      { quality: 'hd', fps: 30, audio: false },
      { cursorOverlay: true },
    );
    expect(videoSource).toEqual({
      kind: 'windows-display',
      x: -1920,
      y: 100,
      width: 1920,
      height: 1080,
      scaleFactor: 1,
      fps: 30,
      maxEdge: 3840,
      cursorOverlay: true,
    });

    await expect(
      adapter.resolveVideoSource!(makeLease({ id: 'missing', name: 'None', width: 100, height: 100 })),
    ).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');

    expect(await adapter.readFrame!('display:2', false)).toBe(FAKE_JPEG_1);
    expect(await adapter.readFrame!('display:2', true)).toEqual({
      jpeg: FAKE_JPEG_1,
      cursor: {
        x: 0.25,
        y: 0.75,
        width: 16,
        height: 16,
        hotX: 1,
        hotY: 1,
        png: FAKE_CURSOR_PNG,
        visible: true,
        shape: 'arrow',
      },
    });

    expect(await adapter.canControl()).toBe(true);
    await adapter.startInput!('display:2');
    const text = '中\ud83d🚀\udc00\\ud83d';
    const event = { kind: 'text', text } as const;
    try {
      await expect(adapter.injectInput!([event])).resolves.toBe(true);
      await expect(adapter.injectInput!([{ kind: 'move', x: 0.5, y: 0.5 }])).resolves.toBe(true);
    } finally {
      await adapter.releaseInput!();
    }
    expect(event.text).toBe(text);

    const lines = (await fs.readFile(inputLog, 'utf8')).trim().split('\n');
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      [{ kind: 'text', text: '中\ufffd🚀\ufffd\\ud83d' }],
      [{ kind: 'move', x: -960, y: 640 }],
      [{ kind: 'release' }],
    ]);
  });

  it('releases control after the native input helper exits and reacquires on the same viewing lease', async () => {
    const inputScript = path.join(tmpRoot, 'exiting-input.fixture.cjs');
    await fs.writeFile(inputScript, `#!${process.execPath}
const readline = require('node:readline');
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (JSON.parse(line).some((event) => event.kind === 'move')) process.exit(1);
  process.stdout.write('ok\\n');
});
`, { mode: 0o755 });
    const display: WindowsNativeDisplay = {
      id: 'display:1', name: 'Primary', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, primary: true,
    };
    const adapter = createDefaultPlatformAdapter({
      platform: 'win32',
      inputBinaryPath: inputScript,
      probeDisplaysOverride: async () => [display],
    });
    const service = new RemoteDesktopService({
      adapter,
      getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    });
    try {
      const { lease, controlling } = await service.handleRequest('viewer', {
        op: 'start', displayId: display.id, control: true,
      }) as RemoteDesktopLease;
      expect(controlling).toBe(true);
      await expect(adapter.injectInput!([])).resolves.toBe(true);
      await expect(adapter.injectInput!([{ kind: 'move', x: 0, y: 0 }])).resolves.toBe(false);
      await expect(service.handleRequest('viewer', { op: 'heartbeat', lease })).resolves.toEqual({ controlling: false });
      await expect(service.handleRequest('viewer', { op: 'control', lease, enabled: true })).resolves.toEqual({ controlling: true });
      await expect(adapter.injectInput!([])).resolves.toBe(true);
    } finally {
      service.dispose();
      await adapter.releaseInput?.();
    }
  });

  it('returns only the requested macOS snapshot and rejects unavailable or invalid frames', async () => {
    const capture = path.join(tmpRoot, 'fake-macos-capture.fixture.cjs');
    await fs.writeFile(capture, `#!${process.execPath}
const [mode, display] = process.argv.slice(2);
if (mode !== '--snapshot') process.exit(2);
if (display === '31') process.stdout.write(Buffer.from(${JSON.stringify(FAKE_JPEG_1)}, 'base64'));
else if (display === '32') process.stdout.write('not a JPEG');
else if (display === '33') process.stdout.write(Buffer.alloc(180001));
else process.exit(3);
`, { mode: 0o755 });
    const adapter = createDefaultPlatformAdapter({ platform: 'darwin', macCaptureBinaryPath: capture });
    await expect(adapter.readFrame?.('31')).resolves.toBe(FAKE_JPEG_1);
    for (const display of ['32', '33', '34', '-1', '4294967296']) {
      await expect(adapter.readFrame?.(display)).resolves.toBeNull();
    }
  });

  it('continues the same Linux pump after capture exits and after a snapshot changes helper settings', async () => {
    const capture = path.join(tmpRoot, 'restarting-linux-capture.fixture.cjs');
    const marker = path.join(tmpRoot, 'capture-started');
    await fs.writeFile(capture, `#!${process.execPath}
const fs = require('node:fs');
process.stdin.on('data', () => {
  const marker = ${JSON.stringify(marker)};
  try { fs.writeFileSync(marker, '', { flag: 'wx' }); process.exit(1); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const jpeg = process.argv[4] === '85' ? ${JSON.stringify(FAKE_JPEG_1)} : ${JSON.stringify(FAKE_JPEG_2)};
  process.stdout.write(jpeg + '\\n');
});
`, { mode: 0o755 });
    const display: LinuxNativeDisplay = {
      id: 'x11:DP-1', name: 'DP-1', x: 0, y: 0, width: 1280, height: 720,
      scale: 1, sessionKind: 'x11', captureOutput: 'x11:0,0,1280,720',
    };
    const session = new LinuxCaptureSession({ captureBinaryPath: capture });
    const exited = Promise.withResolvers<void>();
    const firstFrame = Promise.withResolvers<string>();
    const secondFrame = Promise.withResolvers<string>();
    const readFrame = session.readFrame.bind(session);
    const reads = vi.spyOn(session, 'readFrame').mockImplementation(async (...args) => {
      const result = await readFrame(...args);
      if (result === null) exited.resolve();
      return result;
    });
    const pushed = vi.fn((_lease: string, jpeg: string) => {
      (pushed.mock.calls.length === 1 ? firstFrame : secondFrame).resolve(jpeg);
      return true;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      session.startPump('same-lease', display, {
        pushH264Frame: () => {}, pushJpegFrame: pushed, updateCursor: () => true,
      }, { quality: 'hd', fps: 30, audio: false });
      await exited.promise;
      await vi.advanceTimersByTimeAsync(250);
      expect(reads).toHaveBeenCalledTimes(2);
      await expect(firstFrame.promise).resolves.toBe(FAKE_JPEG_1);
      await expect(session.readFrame(display)).resolves.toBe(FAKE_JPEG_2);
      session.requestKeyframe('same-lease');
      await vi.advanceTimersByTimeAsync(42);
      expect(reads).toHaveBeenCalledTimes(4);
      await expect(secondFrame.promise).resolves.toBe(FAKE_JPEG_1);
      session.stop('same-lease');
      const before = reads.mock.calls.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(reads).toHaveBeenCalledTimes(before);
    } finally {
      session.stop('same-lease');
      vi.useRealTimers();
    }
  });

  it('sends a newly static Linux desktop frame after the media process becomes available', async () => {
    const display: LinuxNativeDisplay = {
      id: 'x11:DP-1', name: 'DP-1', x: 0, y: 0, width: 1280, height: 720,
      scale: 1, sessionKind: 'x11', captureOutput: 'x11:0,0,1280,720',
    };
    const session = new LinuxCaptureSession();
    vi.spyOn(session, 'readFrame').mockResolvedValueOnce(FAKE_JPEG_1).mockResolvedValue(FAKE_JPEG_2);
    const sent: string[] = [];
    let available = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      session.startPump('lease', display, {
        pushH264Frame: () => {},
        pushJpegFrame: (_lease, jpeg) => {
          if (available) sent.push(jpeg);
          return available;
        },
        updateCursor: () => true,
      }, { quality: 'hd', fps: 30, audio: false });
      await vi.advanceTimersByTimeAsync(70);
      available = true;
      await vi.advanceTimersByTimeAsync(70);
      expect(sent).toEqual([FAKE_JPEG_2]);
    } finally {
      session.stop('lease');
      vi.useRealTimers();
    }
  });

  it('runs LinuxCaptureSession pump (dedup + cursor updates + viewerHidden + teardown) and sends normalized Linux input', async () => {
    const capScript = path.join(tmpRoot, 'fake-linux-capture.fixture.cjs');
    await fs.writeFile(
      capScript,
      `#!${process.execPath}
const overlay = process.argv[2] === 'cursor-overlay';
let seq = 0;
process.stdin.on('data', (chunk) => {
  for (const b of chunk) {
    if (b !== 0x66) continue;
    seq += 1;
    if (!overlay) {
      process.stdout.write(${JSON.stringify(FAKE_JPEG_1)} + '\\n');
      continue;
    }
    if (seq === 1) {
      process.stdout.write(JSON.stringify({ jpeg: ${JSON.stringify(FAKE_JPEG_1)}, cursor: { x: 0.1, y: 0.2, width: 16, height: 16, hotX: 1, hotY: 1, png: ${JSON.stringify(FAKE_CURSOR_PNG)}, visible: true, shape: 'arrow' } }) + '\\n');
    } else if (seq === 2) {
      // Stationary pixels, moved cursor!
      process.stdout.write(JSON.stringify({ same: true, cursor: { x: 0.4, y: 0.5, width: 16, height: 16, hotX: 1, hotY: 1, png: ${JSON.stringify(FAKE_CURSOR_PNG)}, visible: true, shape: 'pointer' } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jpeg: ${JSON.stringify(FAKE_JPEG_2)}, cursor: { x: 0.8, y: 0.9, width: 16, height: 16, hotX: 1, hotY: 1, png: ${JSON.stringify(FAKE_CURSOR_PNG)}, visible: true, shape: 'text' } }) + '\\n');
    }
  }
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const linuxDisplay: LinuxNativeDisplay = {
      id: 'x11:DP-1',
      name: 'DP-1',
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
      scale: 1,
      sessionKind: 'x11',
      captureOutput: 'x11:1920,0,1920,1080',
    };

    const spec = buildLinuxCaptureSpawnSpec(linuxDisplay, {
      cursorOverlay: true,
      quality: 80,
      captureBinaryPath: capScript,
    });
    expect(spec).toEqual({
      executable: capScript,
      args: ['cursor-overlay', '1', '80', 'x11:1920,0,1920,1080'],
    });

    const session = new LinuxCaptureSession({ captureBinaryPath: capScript });
    const pushedFrames: Array<{ jpeg: string; cursor?: RemoteDesktopCursor | null }> = [];
    const cursorUpdates: Array<RemoteDesktopCursor | null> = [];
    const firstFrame = Promise.withResolvers<void>();
    const cursorMoved = Promise.withResolvers<void>();
    const secondFrame = Promise.withResolvers<void>();
    const resumedFrame = Promise.withResolvers<void>();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      session.startPump(
        'lease-linux',
        linuxDisplay,
        {
          pushH264Frame: () => {},
          pushJpegFrame: (_lease, jpeg, _durationMs, cursor) => {
            pushedFrames.push({ jpeg, cursor: cursor as RemoteDesktopCursor | null | undefined });
            [firstFrame, secondFrame, resumedFrame][pushedFrames.length - 1]?.resolve();
            return true;
          },
          updateCursor: (_lease, cursor) => {
            cursorUpdates.push(cursor as RemoteDesktopCursor | null);
            cursorMoved.resolve();
            return true;
          },
        },
        { quality: 'auto', fps: 30, audio: false },
        { cursorOverlay: true },
      );
      await firstFrame.promise;
      await vi.advanceTimersByTimeAsync(42);
      await cursorMoved.promise;
      await vi.advanceTimersByTimeAsync(42);
      await secondFrame.promise;

      session.setHidden('lease-linux', true);
      const readFrame = vi.spyOn(session, 'readFrame');
      try {
        await vi.advanceTimersByTimeAsync(400);
        expect(readFrame).not.toHaveBeenCalled();
      } finally {
        readFrame.mockRestore();
      }
      session.setHidden('lease-linux', false);
      await vi.advanceTimersByTimeAsync(100);
      await resumedFrame.promise;
      expect(pushedFrames[2]?.jpeg).toBe(FAKE_JPEG_2);
    } finally {
      session.stop('lease-linux');
      vi.useRealTimers();
    }

    expect(pushedFrames[0]?.jpeg).toBe(FAKE_JPEG_1);
    expect(pushedFrames[1]?.jpeg).toBe(FAKE_JPEG_2);
    expect(cursorUpdates[0]).toEqual({
      x: 0.4,
      y: 0.5,
      width: 16,
      height: 16,
      hotX: 1,
      hotY: 1,
      png: FAKE_CURSOR_PNG,
      visible: true,
      shape: 'pointer',
    });

    const linuxInputLog = path.join(tmpRoot, 'linux-input.jsonl');
    const linuxInputScript = path.join(tmpRoot, 'fake-linux-input.fixture.cjs');
    await fs.writeFile(
      linuxInputScript,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--x11' && args[1] === '--check') {
  process.stdout.write('ready\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(linuxInputLog)}, JSON.stringify({ argv: args }) + '\\n');
process.stdout.write('ready\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(linuxInputLog)}, line + '\\n');
  process.stdout.write('ok\\n');
});
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const linuxAdapter = createDefaultPlatformAdapter({
      platform: 'linux',
      env: { DISPLAY: ':99' },
      linuxCaptureBinaryPath: capScript,
      inputBinaryPath: linuxInputScript,
      probeDisplaysOverride: async () => [linuxDisplay],
    });

    expect(await linuxAdapter.canControl()).toBe(true);
    expect(await linuxAdapter.resolveVideoSource!(makeLease(linuxDisplay))).toEqual({ kind: 'external' });
    expect(await linuxAdapter.readFrame!(linuxDisplay.id, false)).toBe(FAKE_JPEG_1);

    await linuxAdapter.startInput!(linuxDisplay.id);
    expect(await linuxAdapter.injectInput!([{ kind: 'move', x: 0.25, y: 0.75 }])).toBe(true);
    await linuxAdapter.releaseInput!();
    linuxAdapter.stopVideoPump?.();

    const lines = (await fs.readFile(linuxInputLog, 'utf8')).trim().split('\n');
    expect(JSON.parse(lines[0])).toEqual({ argv: ['--x11', '1920', '0', '1920', '1080'] });
    expect(JSON.parse(lines[1])).toEqual([{ kind: 'move', x: 0.25, y: 0.75 }]);
  });

  it('skips Linux capture under sink backpressure, wakes on video drain, and avoids hidden polling', async () => {
    vi.useFakeTimers();
    const session = new LinuxCaptureSession({ env: { DISPLAY: ':99' } });
    const display = {
      id: 'x11-1',
      name: 'Display 1',
      width: 1280,
      height: 720,
      scale: 1,
      isPrimary: true,
      sessionKind: 'x11' as const,
      captureOutput: 'DP-1',
      x: 0,
      y: 0,
    };
    const frames = [FAKE_JPEG_1, FAKE_JPEG_2];
    let readCount = 0;
    const readSpy = vi.spyOn(session, 'readFrame').mockImplementation(async () => {
      const idx = Math.min(readCount, frames.length - 1);
      readCount += 1;
      return frames[idx]!;
    });
    let canAccept = false;
    const drainBox: { listener: (() => void) | null } = { listener: null };
    const pushed: string[] = [];
    try {
      session.startPump(
        'lease-bp',
        display,
        {
          pushJpegFrame: (_lease, jpeg) => {
            pushed.push(jpeg);
            return true;
          },
          pushH264Frame: () => {},
          updateCursor: () => true,
          canAcceptVideoUpdate: () => canAccept,
          onVideoDrain: (listener) => {
            drainBox.listener = listener;
            return () => {
              if (drainBox.listener === listener) drainBox.listener = null;
            };
          },
        },
        { fps: 30, quality: 'hd', audio: false },
      );

      await vi.advanceTimersByTimeAsync(90);
      expect(readCount).toBe(0);
      expect(pushed).toEqual([]);

      canAccept = true;
      drainBox.listener?.();
      await vi.advanceTimersByTimeAsync(1);
      expect(readCount).toBe(1);
      expect(pushed).toEqual([FAKE_JPEG_1]);

      session.setHidden('lease-bp', true);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(readCount).toBe(1);

      session.setHidden('lease-bp', false);
      await vi.advanceTimersByTimeAsync(1);
      expect(readCount).toBe(2);
      expect(pushed).toEqual([FAKE_JPEG_1, FAKE_JPEG_2]);
    } finally {
      readSpy.mockRestore();
      session.stop('lease-bp');
      vi.useRealTimers();
    }
  });

  it('clears the LinuxCaptureSession SIGKILL timer when child emits error without exit', async () => {
    vi.useFakeTimers();
    const session = new LinuxCaptureSession({ env: { DISPLAY: ':99' } });
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: { destroy: vi.fn() },
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(),
    });
    try {
      (session as unknown as { child: typeof fakeChild | null }).child = fakeChild;
      session.stop();
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM');
      fakeChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      await vi.advanceTimersByTimeAsync(3_001);
      expect(fakeChild.kill).not.toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports canCapture false when Linux or Windows native capture is unavailable', async () => {
    const linuxAdapter = createDefaultPlatformAdapter({
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      probeDisplaysOverride: async () => [],
    });
    await expect(linuxAdapter.canCapture?.()).resolves.toBe(false);

    const winAdapter = createDefaultPlatformAdapter({
      platform: 'win32',
      mediaBinaryPath: path.join(tmpRoot, 'missing-media.exe'),
      probeDisplaysOverride: async () => [],
    });
    await expect(winAdapter.canCapture?.()).resolves.toBe(false);
  });

  it('stops Linux preview snapshot capture sessions on pump start, scoped stop, and full stop without disrupting other leases', async () => {
    const displays = [
      { id: '1', name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080, sessionKind: 'x11' as const },
      { id: '2', name: 'DP-2', x: 1920, y: 0, width: 1920, height: 1080, sessionKind: 'x11' as const },
    ];
    const readSpy = vi
      .spyOn(LinuxCaptureSession.prototype, 'readFrame')
      .mockResolvedValue(FAKE_JPEG_1);
    const startPumpSpy = vi.spyOn(LinuxCaptureSession.prototype, 'startPump').mockImplementation(
      function (this: LinuxCaptureSession) {
        this.stop();
      },
    );
    const stopSpy = vi.spyOn(LinuxCaptureSession.prototype, 'stop');
    try {
      const adapter = createDefaultPlatformAdapter({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        probeDisplaysOverride: async () => displays,
      });
      await adapter.listDisplays();

      await adapter.readFrame?.('1', false, undefined, 'lease-1');
      await adapter.readFrame?.('2', false, undefined, 'lease-2');
      const lease1Session = readSpy.mock.instances[0];
      const lease2Session = readSpy.mock.instances[1];
      expect(lease1Session).not.toBe(lease2Session);

      adapter.startVideoPump?.(
        { lease: 'lease-1', display: displays[0]!, controlling: true },
        {
          pushJpegFrame: () => true,
          pushH264Frame: () => {},
          updateCursor: () => true,
        },
      );
      expect(startPumpSpy.mock.instances[0]).toBe(lease1Session);
      expect(stopSpy.mock.instances).toContain(lease1Session);
      expect(stopSpy.mock.instances).not.toContain(lease2Session);

      stopSpy.mockClear();
      adapter.stopVideoPump?.('lease-2');
      expect(stopSpy.mock.instances).toEqual([lease2Session]);
      expect(stopSpy).toHaveBeenCalledWith('lease-2');

      stopSpy.mockClear();
      await adapter.readFrame?.('2', false);
      const orphanSession = readSpy.mock.instances[2];
      adapter.stopVideoPump?.();
      expect(stopSpy.mock.instances).toContain(lease1Session);
      expect(stopSpy.mock.instances).toContain(orphanSession);
    } finally {
      readSpy.mockRestore();
      startPumpSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });
});
