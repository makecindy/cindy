import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteViewerSystemKeyEvent } from '../../../shared/remoteDesktopViewer';
import {
  formatWindowsHandleArg,
  parseViewerShortcutLine,
  shouldCaptureViewerShortcuts,
  ViewerShortcutCaptureController,
  type ShortcutHelperChild,
} from '../shortcutCaptureCore';

function createFakeChild() {
  const emitter = new EventEmitter();
  const stdout = new EventEmitter();
  const stdinEmitter = new EventEmitter();
  const writes: string[] = [];
  const stdin = Object.assign(stdinEmitter, {
    destroyed: false,
    writableEnded: false,
    write: vi.fn((chunk: string) => {
      writes.push(chunk);
      return true;
    }),
    end: vi.fn(() => {
      stdin.destroyed = true;
      stdin.writableEnded = true;
      return stdin;
    }),
  });
  const kill = vi.fn(() => true);
  const child: ShortcutHelperChild & {
    emitStdout(data: string): void;
    emitStdinError(err?: Error): void;
    emitStdoutError(err?: Error): void;
    emitExit(): void;
    emitError(): void;
    writes: string[];
    kill: ReturnType<typeof vi.fn>;
  } = {
    stdin: stdin as unknown as ShortcutHelperChild['stdin'],
    stdout: stdout as unknown as ShortcutHelperChild['stdout'],
    kill,
    on: (event, listener) => emitter.on(event, listener),
    emitStdout: (data) => stdout.emit('data', Buffer.from(data, 'utf8')),
    emitStdinError: (err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })) =>
      stdinEmitter.emit('error', err),
    emitStdoutError: (err = new Error('stdout failed')) => stdout.emit('error', err),
    emitExit: () => emitter.emit('exit', 0),
    emitError: () => emitter.emit('error', new Error('boom')),
    writes,
  };
  return child;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('parseViewerShortcutLine', () => {
  it('parses control tokens, escape, and valid key events', () => {
    expect(parseViewerShortcutLine('ready\r\n')).toEqual({ kind: 'ready' });
    expect(parseViewerShortcutLine('permission')).toEqual({ kind: 'permission' });
    expect(parseViewerShortcutLine('error')).toEqual({ kind: 'error' });
    expect(parseViewerShortcutLine('{"type":"escape"}')).toEqual({ kind: 'escape' });
    expect(
      parseViewerShortcutLine(
        JSON.stringify({
          type: 'key',
          code: 'Tab',
          down: true,
          ctrl: false,
          alt: true,
          shift: false,
          meta: false,
        }),
      ),
    ).toEqual({
      kind: 'key',
      code: 'Tab',
      down: true,
      ctrl: false,
      alt: true,
      shift: false,
      meta: false,
    });
    expect(
      parseViewerShortcutLine(
        JSON.stringify({
          type: 'key',
          code: 'Space',
          down: true,
          ctrl: false,
          alt: false,
          shift: false,
          meta: true,
          repeat: true,
        }),
      ),
    ).toEqual({
      kind: 'key',
      code: 'Space',
      down: true,
      ctrl: false,
      alt: false,
      shift: false,
      meta: true,
      repeat: true,
    });
  });

  it('rejects malformed, oversized, or unknown key payloads', () => {
    expect(parseViewerShortcutLine('')).toBeNull();
    expect(parseViewerShortcutLine('not-json')).toBeNull();
    expect(parseViewerShortcutLine('[]')).toBeNull();
    expect(parseViewerShortcutLine('x'.repeat(1025))).toBeNull();
    expect(
      parseViewerShortcutLine(
        JSON.stringify({
          type: 'key',
          code: 'NotARealKey',
          down: true,
          ctrl: false,
          alt: false,
          shift: false,
          meta: false,
        }),
      ),
    ).toBeNull();
    expect(
      parseViewerShortcutLine(
        JSON.stringify({
          type: 'key',
          code: 'Tab',
          down: 'yes',
          ctrl: false,
          alt: false,
          shift: false,
          meta: false,
        }),
      ),
    ).toBeNull();
  });
});

describe('shouldCaptureViewerShortcuts', () => {
  const base = {
    platform: 'darwin',
    fullscreen: true,
    focused: true,
    inputCaptured: true,
    controlling: true,
    enabled: true,
    desktopTarget: true,
  };

  it('captures only on darwin or win32 when fullscreen, focused, captured, controlling, enabled, and desktop', () => {
    expect(shouldCaptureViewerShortcuts(base)).toBe(true);
    expect(shouldCaptureViewerShortcuts({ ...base, platform: 'win32' })).toBe(true);
    expect(shouldCaptureViewerShortcuts({ ...base, platform: 'linux' })).toBe(false);
    expect(shouldCaptureViewerShortcuts({ ...base, fullscreen: false })).toBe(false);
    expect(shouldCaptureViewerShortcuts({ ...base, focused: false })).toBe(false);
    expect(shouldCaptureViewerShortcuts({ ...base, inputCaptured: false })).toBe(false);
    expect(shouldCaptureViewerShortcuts({ ...base, controlling: false })).toBe(false);
    expect(shouldCaptureViewerShortcuts({ ...base, enabled: false })).toBe(false);
    expect(shouldCaptureViewerShortcuts({ ...base, desktopTarget: false })).toBe(false);
  });
});

describe('formatWindowsHandleArg', () => {
  it('formats 8-byte and 4-byte little-endian handles and rejects zero or empty buffers', () => {
    const h64 = Buffer.alloc(8);
    h64.writeBigInt64LE(0x123456789an, 0);
    expect(formatWindowsHandleArg(h64)).toBe(String(0x123456789an));
    const h32 = Buffer.alloc(4);
    h32.writeInt32LE(0x1234, 0);
    expect(formatWindowsHandleArg(h32)).toBe(String(0x1234));
    expect(formatWindowsHandleArg(Buffer.alloc(8))).toBeNull();
    expect(formatWindowsHandleArg(Buffer.alloc(2))).toBeNull();
    expect(formatWindowsHandleArg(null)).toBeNull();
  });
});

describe('ViewerShortcutCaptureController', () => {
  it('spawns the macOS helper, forwards chunked keys, pings, and cleans up on blur', async () => {
    vi.useFakeTimers();
    const events: RemoteViewerSystemKeyEvent[] = [];
    const child = createFakeChild();
    const spawn = vi.fn(() => child);
    const controller = new ViewerShortcutCaptureController({
      platform: 'darwin',
      resolveBinary: async () => '/bin/macos-input',
      spawn,
      onEvent: (event) => events.push(event),
      pingIntervalMs: 500,
    });

    controller.sync(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledExactlyOnceWith('/bin/macos-input', ['--viewer-shortcuts']);

    child.emitStdout('rea');
    child.emitStdout('dy\n{"type":"key","code":"Tab","down":true,"ctrl":false,"alt":false,"shift":false,"meta":true}\n');
    expect(controller.status).toBe('active');
    expect(events).toEqual([
      { kind: 'status', status: 'active' },
      { kind: 'key', code: 'Tab', down: true, ctrl: false, alt: false, shift: false, meta: true },
    ]);

    await vi.advanceTimersByTimeAsync(500);
    expect(child.writes).toEqual(['ping\n']);

    controller.sync(false);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(controller.status).toBe('idle');
    expect(events.at(-1)).toEqual({ kind: 'status', status: 'idle' });
    controller.dispose();
  });

  it('keeps permission status sticky across blur until resetStatus is called', async () => {
    vi.useFakeTimers();
    const events: RemoteViewerSystemKeyEvent[] = [];
    const child = createFakeChild();
    const controller = new ViewerShortcutCaptureController({
      platform: 'darwin',
      resolveBinary: async () => '/bin/macos-input',
      spawn: () => child,
      onEvent: (event) => events.push(event),
    });

    controller.sync(true);
    await vi.advanceTimersByTimeAsync(0);
    child.emitStdout('permission\n');
    expect(controller.status).toBe('permission');
    expect(child.kill).toHaveBeenCalledOnce();

    controller.sync(false);
    expect(controller.status).toBe('permission');

    controller.resetStatus();
    expect(controller.status).toBe('idle');
    expect(events).toEqual([
      { kind: 'status', status: 'permission' },
      { kind: 'status', status: 'idle' },
    ]);
    controller.dispose();
  });

  it('stops child immediately and emits escape when Ctrl+Alt+Esc triggers', async () => {
    vi.useFakeTimers();
    const events: RemoteViewerSystemKeyEvent[] = [];
    const child = createFakeChild();
    const controller = new ViewerShortcutCaptureController({
      platform: 'darwin',
      resolveBinary: async () => '/bin/macos-input',
      spawn: () => child,
      onEvent: (event) => events.push(event),
    });

    controller.sync(true);
    await vi.advanceTimersByTimeAsync(0);
    child.emitStdout('ready\n{"type":"escape"}\n');
    expect(child.kill).toHaveBeenCalledOnce();
    expect(controller.status).toBe('idle');
    expect(events).toEqual([
      { kind: 'status', status: 'active' },
      { kind: 'status', status: 'idle' },
      { kind: 'escape' },
    ]);
    controller.dispose();
  });

  it('passes formatted HWND on Windows and marks unavailable when handle or binary fails', async () => {
    vi.useFakeTimers();
    const events: RemoteViewerSystemKeyEvent[] = [];
    const child = createFakeChild();
    const spawn = vi.fn(() => child);
    const hwnd = Buffer.alloc(8);
    hwnd.writeBigInt64LE(4242n, 0);
    const winController = new ViewerShortcutCaptureController({
      platform: 'win32',
      resolveBinary: async () => 'C:\\windows-input.exe',
      spawn,
      getWindowHandle: () => hwnd,
      onEvent: (event) => events.push(event),
    });

    winController.sync(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledExactlyOnceWith('C:\\windows-input.exe', ['--viewer-shortcuts', '4242']);
    winController.dispose();

    const noHandleEvents: RemoteViewerSystemKeyEvent[] = [];
    const noHandle = new ViewerShortcutCaptureController({
      platform: 'win32',
      resolveBinary: async () => 'C:\\windows-input.exe',
      spawn: vi.fn(() => createFakeChild()),
      getWindowHandle: () => Buffer.alloc(8),
      onEvent: (event) => noHandleEvents.push(event),
    });
    noHandle.sync(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(noHandle.status).toBe('unavailable');
    expect(noHandleEvents).toEqual([{ kind: 'status', status: 'unavailable' }]);
    noHandle.dispose();
  });

  it('ignores stale async binary resolution after sync(false)', async () => {
    let resolveBinary!: (value: string) => void;
    const spawn = vi.fn(() => createFakeChild());
    const controller = new ViewerShortcutCaptureController({
      platform: 'darwin',
      resolveBinary: () =>
        new Promise<string>((resolve) => {
          resolveBinary = resolve;
        }),
      spawn,
      onEvent: vi.fn(),
    });
    controller.sync(true);
    controller.sync(false);
    resolveBinary('/bin/macos-input');
    await Promise.resolve();
    expect(spawn).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('retires cleanly without throwing when stdin or stdout emits an asynchronous pipe error', async () => {
    vi.useFakeTimers();
    const events: RemoteViewerSystemKeyEvent[] = [];
    const first = createFakeChild();
    const second = createFakeChild();
    const children = [first, second];
    const controller = new ViewerShortcutCaptureController({
      platform: 'darwin',
      resolveBinary: async () => '/mock/macos-input',
      spawn: () => children.shift()!,
      onEvent: (event) => events.push(event),
      pingIntervalMs: 500,
    });

    controller.sync(true);
    await vi.advanceTimersByTimeAsync(0);
    first.emitStdout('ready\n');
    expect(controller.status).toBe('active');

    await vi.advanceTimersByTimeAsync(500);
    expect(first.writes).toEqual(['ping\n']);

    expect(() => first.emitStdinError()).not.toThrow();
    expect(first.kill).toHaveBeenCalledOnce();
    expect(controller.status).toBe('idle');

    await vi.advanceTimersByTimeAsync(1500);
    expect(first.writes).toEqual(['ping\n']);

    controller.sync(true);
    await vi.advanceTimersByTimeAsync(0);
    second.emitStdout('ready\n');
    expect(controller.status).toBe('active');
    expect(() => second.emitStdoutError()).not.toThrow();
    expect(second.kill).toHaveBeenCalledOnce();
    expect(controller.status).toBe('idle');
    controller.dispose();
  });
});
