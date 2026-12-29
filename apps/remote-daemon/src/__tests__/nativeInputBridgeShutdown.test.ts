import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeInputBridge } from '../platform/nativeInputBridge.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn,
}));

class InputHelper extends EventEmitter {
  readonly pid = 123;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly packets: unknown[] = [];
  readonly unref = vi.fn();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  readonly kill = vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
    if (signal === 'SIGKILL') {
      this.signalCode = signal;
      this.emit('exit', null, signal);
    }
    return true;
  });

  constructor({ closeOnKill = false } = {}) {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.packets.push(JSON.parse(chunk.toString()));
      this.stdout.write('ok\n');
    });
    if (closeOnKill) this.once('exit', () => this.emit('close', null, this.signalCode));
  }

  exitNormally() {
    this.exitCode = 0;
    this.emit('exit', 0, null);
    this.emit('close', 0, null);
  }
}

function queueHelper(options?: ConstructorParameters<typeof InputHelper>[0]) {
  const helper = new InputHelper(options);
  spawn.mockImplementationOnce(() => {
    queueMicrotask(() => helper.stdout.write('ready\n'));
    return helper;
  });
  return helper;
}

function createBridge() {
  return new NativeInputBridge({
    binaryPath: process.execPath,
    serveArgs: ['--test-helper'],
    resolveDisplay: async (id) => ({ id, name: id, x: 0, y: 0, width: 300, height: 200 }),
  });
}

describe('NativeInputBridge helper shutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawn.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('bounds release and restart even when a killed helper never emits close', async () => {
    const stale = queueHelper();
    const fresh = queueHelper();
    const bridge = createBridge();
    await bridge.start('1', undefined, 'a');
    const released = vi.fn();
    const release = bridge.release().then(released);
    const start = bridge.start('1', undefined, 'b');

    await vi.advanceTimersByTimeAsync(1499);
    expect(stale.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stale.kill.mock.calls.map(([signal]) => signal ?? 'SIGTERM')).toEqual(['SIGTERM']);
    expect(released).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);

    expect(stale.kill.mock.calls.map(([name]) => name ?? 'SIGTERM')).toEqual(['SIGTERM', 'SIGKILL']);
    expect(stale.signalCode).toBe('SIGKILL');
    expect(released).toHaveBeenCalledTimes(1);
    expect(stale.unref).toHaveBeenCalledTimes(1);
    expect(stale.stdout.destroyed).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    await release;
    await start;
    stale.emit('close', null, 'SIGKILL');
    expect(await bridge.inject([{ kind: 'release' }], '1')).toBe(true);
    expect(fresh.kill).not.toHaveBeenCalled();
    bridge.stop();
  });

  it('lets a cooperative helper finish and cancels its timers before the next start', async () => {
    const old = queueHelper();
    const fresh = queueHelper();
    const bridge = createBridge();
    await bridge.start('1');
    const released = vi.fn();
    const drained = once(old.stdin, 'finish');
    const release = bridge.release().then(released);
    await drained;
    await vi.advanceTimersByTimeAsync(299);
    expect(released).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    old.exitNormally();
    await release;
    expect(released).toHaveBeenCalledTimes(1);
    expect(old.packets).toEqual([[{ kind: 'release' }]]);
    expect(old.exitCode).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await bridge.start('1');
    await vi.advanceTimersByTimeAsync(4000);
    expect(old.kill).not.toHaveBeenCalled();
    expect(fresh.kill).not.toHaveBeenCalled();
    expect(await bridge.inject([{ kind: 'release' }])).toBe(true);
    bridge.stop();
  });

  it('keeps a shared helper for the other lease and restarts after the last lease stops', async () => {
    const old = queueHelper({ closeOnKill: true });
    const fresh = queueHelper();
    const bridge = createBridge();
    await bridge.start('1', undefined, 'a');
    await bridge.start('2', undefined, 'b');
    bridge.stop('a', '1');
    expect(await bridge.inject([{ kind: 'release' }], '2')).toBe(true);
    expect(old.packets).toEqual([[{ kind: 'release' }], [{ kind: 'release' }]]);
    expect(old.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);

    bridge.stop('b', '2');
    const start = bridge.start('1', undefined, 'c');
    await vi.advanceTimersByTimeAsync(3500);
    expect(old.kill.mock.calls.map(([name]) => name ?? 'SIGTERM')).toEqual(['SIGTERM', 'SIGKILL']);
    expect(spawn).toHaveBeenCalledTimes(2);
    await start;
    expect(await bridge.inject([{ kind: 'release' }], '1')).toBe(true);
    expect(fresh.kill).not.toHaveBeenCalled();
    bridge.stop();
  });
});
