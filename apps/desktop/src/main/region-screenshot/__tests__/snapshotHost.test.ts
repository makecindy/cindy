import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFileAsync: vi.fn(),
  app: {
    isPackaged: true,
    getAppPath: vi.fn(() => '/app'),
    getPath: vi.fn(() => '/user-data'),
  },
  fs: {
    readFile: vi.fn(),
    access: vi.fn(),
    mkdir: vi.fn(),
    copyFile: vi.fn(),
    rename: vi.fn(),
  },
}));
vi.mock('electron', () => ({ app: mocks.app }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
  execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.execFileAsync }),
}));
vi.mock('node:fs/promises', () => ({ default: mocks.fs }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
import {
  isLinuxX11SnapshotSupported,
  resetDevSnapshotBinaryCacheForTest,
  resolveSnapshotBinary,
  SnapshotHelper,
  windowsSnapshotCargoTarget,
} from '../snapshotHost';

describe('snapshot helper failure isolation', () => {
  let child: EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: null;
    kill: ReturnType<typeof vi.fn>;
  };
  let helper: SnapshotHelper;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('process', Object.defineProperties(Object.create(process), {
      resourcesPath: { value: 'resources' },
      platform: { value: 'win32' },
    }));
    child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      kill: vi.fn(),
    });
    mocks.spawn.mockReturnValue(child);
    helper = await SnapshotHelper.start();
  });
  afterEach(() => {
    helper?.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('settles pending requests on pipe errors and tolerates late errors after disposal', async () => {
    const result = helper.windows();
    expect(() =>
      child.stdin.emit('error', Object.assign(new Error('closed'), { code: 'EPIPE' })),
    ).not.toThrow();
    await expect(result).resolves.toEqual([]);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(() => child.stdin.emit('error', new Error('late'))).not.toThrow();
    await expect(helper.windows()).resolves.toEqual([]);
  });

  it('degrades when writing throws synchronously', async () => {
    vi.spyOn(child.stdin, 'write').mockImplementation(() => {
      throw new Error('closed');
    });
    await expect(helper.windows()).resolves.toEqual([]);
  });

  it('resolves the native hit only against captured windows, without falling through an occluder', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    const captured = [
      { handle: 5, pid: 9, rect: [0, 0, 200, 300] as [number, number, number, number] },
      { handle: 6, pid: 10, rect: [20, 20, 100, 100] as [number, number, number, number] },
    ];
    const request = helper.windowAt(captured, 30, 40, [99]);
    expect(JSON.parse(child.stdin.read().toString())).toMatchObject({ op: 'window-at', x: 30, y: 40, exclude: [99] });
    child.stdout.write(JSON.stringify({ id: 1, hwnd: 6 }) + '\n');
    await expect(request).resolves.toBe(captured[1]);
    const occluded = helper.windowAt(captured, 30, 40, [99]);
    child.stdout.write(JSON.stringify({ id: 2, hwnd: 77 }) + '\n');
    await expect(occluded).resolves.toBeNull();
    const stale = helper.windowAt(captured, 150, 40, [99]);
    child.stdout.write(JSON.stringify({ id: 3, hwnd: 6 }) + '\n');
    await expect(stale).resolves.toBeNull();
    const unavailable = helper.windowAt(captured, 30, 40, [99]);
    child.stdout.write(JSON.stringify({ id: 4, error: 'unknown-op' }) + '\n');
    await expect(unavailable).resolves.toBe(captured[0]);
  });

  it('bounds a stuck helper instead of accumulating timed-out queries', async () => {
    const result = helper.windows();
    await vi.advanceTimersByTimeAsync(1500);
    await expect(result).resolves.toEqual([]);
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(helper.windows()).resolves.toEqual([]);
  });

  it('accepts valid geometry and ignores malformed replies', async () => {
    const result = helper.windows();
    child.stdout.write('not json\n');
    child.stdout.write('null\n[]\n');
    child.stdout.write(
      JSON.stringify({
        id: 1,
        windows: [
          { hwnd: 5, pid: 9, rect: [0, 0, 20, 30], snapRects: [[0, 5, 20, 30], [-1, 0, 20, 30], [0, 0, -1, 2], null] },
          { hwnd: 7, rect: [0, 0, 20, 30] },
          { hwnd: 6, rect: [0, 0, -1, 2] },
        ],
      }) + '\n',
    );
    await expect(result).resolves.toEqual([
      { handle: 5, pid: 9, rect: [0, 0, 20, 30], snapRects: [[0, 5, 20, 30]] },
      { handle: 7, pid: null, rect: [0, 0, 20, 30] },
    ]);
  });

  it.each([
    { preferredRect: [10, 20, 190, 280], expected: { preferredRect: [10, 20, 190, 280] } },
    { preferredRect: [100, 100, 190, 280], expected: {} },
    { preferredRect: [0, 0, -1, 30], expected: {} },
    { preferredRect: undefined, expected: {} },
  ])('preserves only a valid content region containing the query point: $preferredRect', async ({ preferredRect, expected }) => {
    const result = helper.elements({ handle: 5, pid: null, rect: [0, 0, 200, 300] }, 30, 40);
    child.stdout.write(JSON.stringify({ id: 1, rects: [[20, 30, 60, 70], [100, 100, 110, 110], null], preferredRect }) + '\n');
    await expect(result).resolves.toEqual({ rects: [[20, 30, 60, 70]], ...expected });
  });

  it('resolves scrolling only to a captured window containing the selection center', async () => {
    const overlay = { handle: 4, pid: 8, rect: [0, 0, 100, 100] as [number, number, number, number] };
    const source = { handle: 5, pid: 9, rect: [0, 0, 20, 30] as [number, number, number, number] };
    const candidates = [overlay, source];
    const valid = helper.scrollTarget(candidates, 10, 10);
    child.stdout.write(JSON.stringify({ id: 1, hwnd: 5, pid: 9 }) + '\n');
    await expect(valid).resolves.toEqual(source);
    const reused = helper.scrollTarget(candidates, 10, 10);
    child.stdout.write(JSON.stringify({ id: 2, hwnd: 5, pid: 10 }) + '\n');
    await expect(reused).resolves.toBeNull();
    const newWindow = helper.scrollTarget(candidates, 10, 10);
    child.stdout.write(JSON.stringify({ id: 3, hwnd: 6, pid: 9 }) + '\n');
    await expect(newWindow).resolves.toBeNull();
    const outside = helper.scrollTarget(candidates, 25, 10);
    child.stdout.write(JSON.stringify({ id: 4, hwnd: 5, pid: 9 }) + '\n');
    await expect(outside).resolves.toBeNull();
  });

  it('does not start a native helper on an unsupported platform or Wayland', async () => {
    expect(helper.isAvailable()).toBe(true);
    vi.stubGlobal('process', Object.defineProperties(Object.create(process), {
      platform: { value: 'linux' },
      env: { value: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' } },
    }));
    mocks.spawn.mockClear();
    const unsupported = await SnapshotHelper.start();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(unsupported.isAvailable()).toBe(false);
    await expect(unsupported.windows()).resolves.toEqual([]);
    await expect(unsupported.capture({ x: 0, y: 0, width: 2, height: 2 }, 960)).resolves.toBeNull();
    unsupported.dispose();
    helper.dispose();
    expect(helper.isAvailable()).toBe(false);
  });

  it('starts the Linux X11 snapshot helper only on pure local X11 and forwards exclusions', async () => {
    expect(isLinuxX11SnapshotSupported('linux', { DISPLAY: ':0' })).toBe(true);
    expect(isLinuxX11SnapshotSupported('linux', { DISPLAY: ':97.0' })).toBe(true);
    expect(isLinuxX11SnapshotSupported('linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
    expect(isLinuxX11SnapshotSupported('linux', { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' })).toBe(false);
    expect(isLinuxX11SnapshotSupported('linux', { DISPLAY: '192.168.1.5:0' })).toBe(false);
    expect(isLinuxX11SnapshotSupported('linux', {})).toBe(false);

    vi.stubGlobal('process', Object.defineProperties(Object.create(process), {
      platform: { value: 'linux' },
      resourcesPath: { value: 'resources' },
      env: { value: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' } },
    }));
    const linuxChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      kill: vi.fn(),
    });
    mocks.spawn.mockClear();
    mocks.spawn.mockReturnValue(linuxChild);

    const linuxHelper = await SnapshotHelper.start();
    try {
      expect(mocks.spawn).toHaveBeenCalledWith(
        expect.stringContaining('cindy-linux-screenshot-snapshot'),
        [],
        expect.any(Object),
      );
      const captured = [
        { handle: 101, pid: 2001, rect: [0, 0, 400, 300] as [number, number, number, number] },
        { handle: 102, pid: 2002, rect: [20, 20, 200, 200] as [number, number, number, number] },
      ];
      const hitPromise = linuxHelper.windowAt(captured, 50, 50, [999]);
      expect(JSON.parse(linuxChild.stdin.read().toString())).toMatchObject({
        op: 'window-at',
        x: 50,
        y: 50,
        exclude: [999],
      });
      linuxChild.stdout.write(JSON.stringify({ id: 1, hwnd: 102 }) + '\n');
      await expect(hitPromise).resolves.toBe(captured[1]);

      const scrollTargetPromise = linuxHelper.scrollTarget(captured, 50, 50, [999]);
      expect(JSON.parse(linuxChild.stdin.read().toString())).toMatchObject({
        op: 'scroll-target',
        x: 50,
        y: 50,
        exclude: [999],
      });
      linuxChild.stdout.write(JSON.stringify({ id: 2, hwnd: 102, pid: 2002 }) + '\n');
      await expect(scrollTargetPromise).resolves.toBe(captured[1]);

      const scrollPromise = linuxHelper.scroll(captured[1], 50, 50, -80, [999]);
      expect(JSON.parse(linuxChild.stdin.read().toString())).toMatchObject({
        op: 'scroll',
        hwnd: 102,
        pid: 2002,
        x: 50,
        y: 50,
        delta: -80,
        exclude: [999],
      });
      linuxChild.stdout.write(JSON.stringify({ id: 3, ok: true }) + '\n');
      await expect(scrollPromise).resolves.toBe(true);

      const framePromise = linuxHelper.capture({ x: 20, y: 40, width: 2, height: 2 }, 960);
      expect(JSON.parse(linuxChild.stdin.read().toString())).toMatchObject({
        op: 'frame',
        x: 20,
        y: 40,
        width: 2,
        height: 2,
        edge: 960,
        encoding: 'bgra',
      });
      const pixels = Buffer.from([0x99, 0x66, 0x33, 0xff, 0x99, 0x66, 0x33, 0xff, 0x99, 0x66, 0x33, 0xff, 0x99, 0x66, 0x33, 0xff]);
      linuxChild.stdout.write(
        Buffer.concat([
          Buffer.from(JSON.stringify({ id: 4, width: 2, height: 2, encoding: 'bgra', byteLength: 16 }) + '\n'),
          pixels,
        ]),
      );
      const frame = await framePromise;
      expect(frame).toEqual({ width: 2, height: 2, data: new Uint8Array(pixels) });
      expect(frame?.data.byteOffset).toBe(0);
      expect(frame?.data.buffer.byteLength).toBe(16);

      const evenPromise = linuxHelper.capture({ x: 20, y: 40, width: 65, height: 33 }, 1920, false, { even: true });
      expect(JSON.parse(linuxChild.stdin.read().toString())).toMatchObject({
        op: 'frame',
        x: 20,
        y: 40,
        width: 65,
        height: 33,
        edge: 1920,
        encoding: 'bgra',
        even: true,
      });
      linuxChild.stdout.write(
        Buffer.concat([
          Buffer.from(JSON.stringify({ id: 5, width: 2, height: 2, encoding: 'bgra', byteLength: 16 }) + '\n'),
          pixels,
        ]),
      );
      await expect(evenPromise).resolves.toEqual({ width: 2, height: 2, data: new Uint8Array(pixels) });
    } finally {
      linuxHelper.dispose();
    }
  });

  it('accepts bounded native BGRA pixels and rejects inconsistent frame replies', async () => {
    const rect = { x: -100, y: 20, width: 2, height: 2 };
    const good = helper.capture(rect, 960);
    child.stdout.write(JSON.stringify({ id: 1, width: 2, height: 2, pixels: Buffer.alloc(16, 255).toString('base64') }) + '\n');
    const goodFrame = await good;
    expect(goodFrame).toEqual({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
    expect(goodFrame?.data.byteOffset).toBe(0);
    expect(goodFrame?.data.buffer.byteLength).toBe(16);
    const short = helper.capture(rect, 960);
    child.stdout.write(JSON.stringify({ id: 2, width: 2, height: 2, pixels: 'AAAA' }) + '\n');
    await expect(short).resolves.toBeNull();
    const oversized = helper.capture(rect, 960);
    child.stdout.write(JSON.stringify({ id: 3, width: 961, height: 2, pixels: '' }) + '\n');
    await expect(oversized).resolves.toBeNull();
  });

  it.each([true, false])('requires a verified color path and drops the HDR monitor ICC (HDR marker: %s)', async marked => {
    const capture = helper.capture({ x: 0, y: 0, width: 1, height: 1 }, 960, 'verify-sdr');
    const header = { id: 1, encoding: 'bgra', width: 1, height: 1, byteLength: 4,
      icc: 'AQID', sdrVerified: false, ...(marked && { sdrFromHdr: true }) };
    const pixels = Buffer.from([32, 32, 32, 255]);
    child.stdout.write(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), pixels]));
    await expect(capture).resolves.toEqual(marked
      ? { width: 1, height: 1, data: new Uint8Array(pixels), sdrFromHdr: true } : null);
  });

  it('reads split binary frames without consuming the next reply or sharing unrelated bytes', async () => {
    const rect = { x: 0, y: 0, width: 2, height: 2 };
    const frame = helper.capture(rect, 960);
    const windows = helper.windows();
    const requests = child.stdin.read().toString().trim().split('\n').map((line: string) => JSON.parse(line));
    expect(requests[0]).toMatchObject({ op: 'frame', encoding: 'bgra' });
    const pixels = Buffer.from([10, 13, 255, 255, 0, 128, 10, 255, 1, 2, 3, 255, 4, 5, 6, 255]);
    const header = Buffer.from(JSON.stringify({ id: 1, encoding: 'bgra', width: 2, height: 2, byteLength: 16 }) + '\n');
    child.stdout.write(header.subarray(0, 7));
    child.stdout.write(Buffer.concat([header.subarray(7), pixels.subarray(0, 5)]));
    child.stdout.write(Buffer.concat([pixels.subarray(5), Buffer.from('{"id":2,"windows":[]}\n')]));
    await vi.advanceTimersByTimeAsync(1500);
    const result = await frame;
    expect(result).toEqual({ width: 2, height: 2, data: new Uint8Array(pixels) });
    expect(result?.data.buffer.byteLength).toBe(16);
    await expect(windows).resolves.toEqual([]);
    expect(child.kill).not.toHaveBeenCalled();
    const next = helper.capture(rect, 960);
    child.stdout.write(Buffer.concat([
      Buffer.from('{"id":3,"encoding":"bgra","width":2,"height":2,"byteLength":16}\n'),
      Buffer.alloc(16, 42),
    ]));
    await expect(next).resolves.toMatchObject({ data: new Uint8Array(16).fill(42) });
    expect(result?.data).toEqual(new Uint8Array(pixels));
  });

  it.each([
    { width: 961, height: 2, byteLength: 7688 },
    { width: 2, height: 2, byteLength: 15 },
    { width: 0, height: 2, byteLength: 0 },
    { width: 2, height: 2, byteLength: 16, id: 99 },
  ])('abandons the stream for an invalid binary header: %j', async (invalid) => {
    const frame = helper.capture({ x: 0, y: 0, width: 2, height: 2 }, 960);
    const windows = helper.windows();
    child.stdout.write(JSON.stringify({ id: 1, encoding: 'bgra', ...invalid }) + '\n');
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(frame).resolves.toBeNull();
    await expect(windows).resolves.toEqual([]);
  });

  it.each(['end', 'timeout'])('drops an incomplete binary frame on %s', async (failure) => {
    const frame = helper.capture({ x: 0, y: 0, width: 2, height: 2 }, 960);
    child.stdout.write('{"id":1,"encoding":"bgra","width":2,"height":2,"byteLength":16}\n');
    child.stdout.write(Buffer.alloc(8, 255));
    if (failure === 'end') child.stdout.emit('end');
    else await vi.advanceTimersByTimeAsync(1500);
    expect(child.kill).toHaveBeenCalledTimes(1);
    await expect(frame).resolves.toBeNull();
    child.stdout.emit('data', Buffer.alloc(8, 255));
    await expect(helper.windows()).resolves.toEqual([]);
  });

  it('returns an already-cached dev binary on the first non-blocking resolve without rebuilding', async () => {
    resetDevSnapshotBinaryCacheForTest();
    mocks.app.isPackaged = false;
    mocks.fs.readFile.mockResolvedValue(Buffer.from('source'));
    mocks.fs.access.mockResolvedValue(undefined);
    mocks.execFileAsync.mockReset();
    try {
      const binary = await resolveSnapshotBinary(false);
      expect(binary).toContain('region-screenshot');
      expect(mocks.execFileAsync).not.toHaveBeenCalled();
    } finally {
      mocks.app.isPackaged = true;
      resetDevSnapshotBinaryCacheForTest();
    }
  });

  it('does not block on a cold dev build when waitForBuild is false, then serves the built binary', async () => {
    resetDevSnapshotBinaryCacheForTest();
    mocks.app.isPackaged = false;
    mocks.fs.readFile.mockResolvedValue(Buffer.from('source'));
    mocks.fs.access.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mocks.fs.mkdir.mockResolvedValue(undefined);
    mocks.fs.copyFile.mockResolvedValue(undefined);
    mocks.fs.rename.mockResolvedValue(undefined);
    let finishBuild!: () => void;
    mocks.execFileAsync.mockReset().mockImplementation(
      () => new Promise<void>((resolve) => { finishBuild = resolve; }),
    );
    try {
      await expect(resolveSnapshotBinary(false)).resolves.toBeNull();
      const pendingBuild = resolveSnapshotBinary(true);
      finishBuild();
      const built = await pendingBuild;
      expect(built).toContain('region-screenshot');
      await expect(resolveSnapshotBinary(false)).resolves.toBe(built);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
    } finally {
      mocks.app.isPackaged = true;
      resetDevSnapshotBinaryCacheForTest();
    }
  });

  it('runs the Linux X11 snapshot build script with node instead of Electron process.execPath', async () => {
    resetDevSnapshotBinaryCacheForTest();
    vi.stubGlobal('process', Object.defineProperties(Object.create(process), {
      platform: { value: 'linux' },
      arch: { value: 'x64' },
      execPath: { value: '/opt/cindy/electron' },
      env: { value: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' } },
    }));
    mocks.app.isPackaged = false;
    mocks.fs.readFile.mockResolvedValue(Buffer.from('source'));
    mocks.fs.access.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mocks.fs.mkdir.mockResolvedValue(undefined);
    mocks.execFileAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    try {
      const built = await resolveSnapshotBinary(true);
      expect(built).toContain('cindy-linux-screenshot-snapshot');
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
      const [command, args] = mocks.execFileAsync.mock.calls[0] as [string, string[]];
      expect(command).toBe('node');
      expect(command).not.toBe('/opt/cindy/electron');
      expect(args[0]).toMatch(/linux-x11-snapshot[\\/]build\.mjs$/);
      expect(args[1]).toContain('region-screenshot');
    } finally {
      mocks.app.isPackaged = true;
      resetDevSnapshotBinaryCacheForTest();
    }
  });

  it.each([
    ['arm64', 'aarch64-pc-windows-msvc'],
    ['x64', 'x86_64-pc-windows-msvc'],
  ] as const)(
    'passes explicit --target %s and copies target output for Windows dev snapshot builds',
    async (arch, targetTriple) => {
      expect(windowsSnapshotCargoTarget(arch)).toBe(targetTriple);
      expect(() => windowsSnapshotCargoTarget('ia32')).toThrow(
        'Unsupported Windows snapshot architecture',
      );
      resetDevSnapshotBinaryCacheForTest();
      vi.stubGlobal(
        'process',
        Object.defineProperties(Object.create(process), {
          platform: { value: 'win32' },
          arch: { value: arch },
        }),
      );
      mocks.app.isPackaged = false;
      mocks.fs.readFile.mockResolvedValue(Buffer.from('source'));
      mocks.fs.access.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mocks.fs.mkdir.mockResolvedValue(undefined);
      mocks.fs.copyFile.mockReset().mockResolvedValue(undefined);
      mocks.fs.rename.mockResolvedValue(undefined);
      mocks.execFileAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
      try {
        const built = await resolveSnapshotBinary(true);
        expect(built).toContain('cindy-windows-screenshot-snapshot.exe');
        expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
        const [, args] = mocks.execFileAsync.mock.calls[0] as [string, string[]];
        expect(args.slice(0, 5)).toEqual([
          'build',
          '--release',
          '--locked',
          '--target',
          targetTriple,
        ]);
        const [copySource] = mocks.fs.copyFile.mock.calls[0] as [string, string];
        expect(copySource).toContain(targetTriple);
        expect(copySource).toMatch(/release[\\/]cindy-windows-screenshot-snapshot\.exe$/);
      } finally {
        mocks.app.isPackaged = true;
        resetDevSnapshotBinaryCacheForTest();
      }
    },
  );

  it('ignores a legacy untargeted Windows dev cache and rebuilds with the explicit cargo target', async () => {
    resetDevSnapshotBinaryCacheForTest();
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        platform: { value: 'win32' },
        arch: { value: 'arm64' },
      }),
    );
    const legacyHash = createHash('sha256')
      .update('arm64')
      .update('v1')
      .update('source')
      .update('source')
      .update('source')
      .digest('hex');
    const legacyBinary = path.join(
      '/user-data',
      'region-screenshot',
      'native',
      legacyHash,
      'cindy-windows-screenshot-snapshot.exe',
    );
    mocks.app.isPackaged = false;
    mocks.fs.readFile.mockResolvedValue(Buffer.from('source'));
    mocks.fs.access.mockImplementation(async (candidate: string) => {
      if (candidate === legacyBinary) return undefined;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mocks.fs.mkdir.mockResolvedValue(undefined);
    mocks.fs.copyFile.mockReset().mockResolvedValue(undefined);
    mocks.fs.rename.mockResolvedValue(undefined);
    mocks.execFileAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    try {
      const built = await resolveSnapshotBinary(true);
      expect(built).toContain('cindy-windows-screenshot-snapshot.exe');
      expect(built).not.toBe(legacyBinary);
      expect(built).not.toContain(legacyHash);
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(1);
      const [, args] = mocks.execFileAsync.mock.calls[0] as [string, string[]];
      expect(args.slice(0, 5)).toEqual([
        'build',
        '--release',
        '--locked',
        '--target',
        'aarch64-pc-windows-msvc',
      ]);
    } finally {
      mocks.app.isPackaged = true;
      resetDevSnapshotBinaryCacheForTest();
    }
  });
});
