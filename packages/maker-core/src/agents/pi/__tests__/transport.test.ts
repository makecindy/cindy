import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

import {
  attachJsonlReader,
  createPiStdioTransport,
  type PiTransport,
} from '../transport.js';

function makeChild(pid: number | null = 4321) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number | undefined;
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid ?? undefined;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  Object.assign(child.stdout, { destroy: vi.fn() });
  Object.assign(child.stderr, { destroy: vi.fn() });
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn() });
  child.kill = vi.fn();
  return child;
}

function makeTransport(onProcessSpawned?: (pid: number) => (() => void), child = makeChild()): { transport: PiTransport; child: ReturnType<typeof makeChild> } {
  mocks.spawn.mockReturnValue(child);
  const transport = createPiStdioTransport({
    onProcessSpawned,
    binaryPath: '/pi',
    args: ['--mode', 'rpc'],
    cwd: '/work',
    env: {},
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } } as never,
  });
  return { transport, child };
}

beforeEach(() => {
  mocks.spawn.mockReset();
});

afterEach(() => { vi.useRealTimers(); });

describe('createPiStdioTransport', () => {
  it('spawns pi with --mode rpc and piped stdio', () => {
    makeTransport();
    expect(mocks.spawn).toHaveBeenCalledWith(
      '/pi',
      ['--mode', 'rpc'],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );
  });

  it('spawns pi with windowsHide so Windows sessions do not fork conhost.exe (#5173)', () => {
    makeTransport();
    const options = mocks.spawn.mock.calls[0]?.[2] as Record<string, unknown> | undefined;
    expect(options).toMatchObject({ windowsHide: true });
  });

  it('closes an unspawned process twice without signalling or arming exit timers', async () => {
    vi.useFakeTimers();
    const register = vi.fn();
    const { transport, child } = makeTransport(register, makeChild(null));
    const closed = vi.fn();
    transport.onClose(closed);
    const attempts = Promise.allSettled([transport.close(), transport.close()]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await attempts).toEqual([{ status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }]);
    expect(child.kill).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(child.eventNames()).toEqual(['error']);
    expect(child.listenerCount('error')).toBe(1);
    for (const stream of [child.stdin, child.stdout, child.stderr]) expect(stream.eventNames()).toEqual([]);
    expect(closed).toHaveBeenCalledTimes(1);
    await expect(transport.writeLine('{}')).rejects.toThrow(/closed/);
    expect(child.stdin.write).not.toHaveBeenCalled();
  });

  it.each(['before', 'after'] as const)('does not signal if ENOENT arrives %s close begins', async (when) => {
    vi.useFakeTimers();
    const register = vi.fn();
    const { transport, child } = makeTransport(register, makeChild(null));
    const closed = vi.fn();
    const error = Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' });
    transport.onClose(closed);
    if (when === 'before') child.emit('error', error);
    const closing = transport.close();
    if (when === 'after') child.emit('error', error);
    child.emit('close', -2, null);
    await closing;
    expect(child.kill).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(child.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    if (when === 'before') expect(closed).toHaveBeenCalledWith({
      code: null, signal: null, reason: 'pi process error: spawn pi ENOENT',
    });
  });

  it('logs a late spawn error even when close() ran before the error event arrived', async () => {
    const child = makeChild(null);
    mocks.spawn.mockReturnValue(child);
    const errorLog = vi.fn();
    const logger = {
      trace() {}, debug() {}, info() {}, warn() {}, error: errorLog, fatal() {},
      child() { return this; },
    };
    const transport = createPiStdioTransport({
      binaryPath: '/pi',
      args: ['--mode', 'rpc'],
      cwd: '/work',
      env: {},
      logger: logger as never,
    });
    const closed = vi.fn();
    transport.onClose(closed);
    await transport.close();
    child.emit('error', Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' }));
    expect(errorLog).toHaveBeenCalledExactlyOnceWith('pi process error', { message: 'spawn pi ENOENT' });
    expect(child.kill).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(child.eventNames()).toEqual([]);
  });

  it('retries after unconfirmed termination and drains a real exit before releasing registration', async () => {
    vi.useFakeTimers();
    const dispose = vi.fn();
    const register = vi.fn(() => dispose);
    const { transport, child } = makeTransport(register);
    const observed: string[] = [];
    const closed = vi.fn((info) => observed.push(`exit:${info.code}`));
    transport.onClose(closed);
    transport.onLine((line) => observed.push(line));
    const failure = expect(transport.close()).rejects.toThrow(/did not confirm exit after SIGKILL/);
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    await vi.advanceTimersByTimeAsync(5_000);
    await failure;
    expect(dispose).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledExactlyOnceWith(4321);

    const retry = transport.close();
    child.emit('exit', 23, null);
    child.stdout.emit('data', '{"tail":true}\n');
    await vi.advanceTimersByTimeAsync(249);
    expect(observed).toEqual(['{"tail":true}']);
    await vi.advanceTimersByTimeAsync(1);
    await retry;
    child.emit('close', 23, null);
    expect(observed).toEqual(['{"tail":true}', 'exit:23']);
    expect(closed).toHaveBeenCalledExactlyOnceWith({
      code: 23, signal: null, reason: 'pi process exited (code=23, signal=null)',
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL'], ['SIGTERM']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('close() is idempotent under concurrency (round 21 H-1 — no twin SIGTERM/SIGKILL)', async () => {
    const { transport, child } = makeTransport();
    const p1 = transport.close();
    const p2 = transport.close();
    setImmediate(() => child.emit('close', null, null));
    await Promise.all([p1, p2]);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(transport.isClosed()).toBe(true);
  });

  it('rejects writeLine during in-flight close, before child exits (round 40-w4-t16)', async () => {
    const { transport, child } = makeTransport();
    const closePromise = transport.close();
    await expect(transport.writeLine('{"x":1}')).rejects.toThrow(/closed/);
    expect(child.stdin.write).not.toHaveBeenCalled();
    child.emit('close', null, null);
    await closePromise;
  });

  it('escalates to SIGKILL after grace period (round 21 H-1 semantics)', async () => {
    vi.useFakeTimers();
    try {
      const { transport, child } = makeTransport();
      const closePromise = transport.close();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      child.emit('close', null, null);
      await closePromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a full termination attempt after SIGKILL exit is unconfirmed', async () => {
    vi.useFakeTimers();
    try {
      const { transport, child } = makeTransport();
      child.kill.mockImplementation(() => true);
      const onClose = vi.fn();
      transport.onClose(onClose);

      const firstClose = transport.close();
      const firstRejected = expect(firstClose).rejects.toThrow(
        /did not confirm exit after SIGKILL/,
      );
      await vi.advanceTimersByTimeAsync(8_000);
      await firstRejected;
      expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(onClose).not.toHaveBeenCalled();
      expect(transport.isClosed()).toBe(true);
      await expect(transport.writeLine('{"x":1}')).rejects.toThrow(/closed/);

      const retry = transport.close();
      const concurrentRetry = transport.close();
      expect(concurrentRetry).toBe(retry);
      expect(child.kill.mock.calls).toEqual([
        ['SIGTERM'],
        ['SIGKILL'],
        ['SIGTERM'],
      ]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(child.kill.mock.calls).toEqual([
        ['SIGTERM'],
        ['SIGKILL'],
        ['SIGTERM'],
        ['SIGKILL'],
      ]);

      child.emit('close', null, 'SIGKILL');
      await expect(retry).resolves.toBeUndefined();
      await expect(concurrentRetry).resolves.toBeUndefined();
      expect(onClose).toHaveBeenCalledTimes(1);

      await expect(transport.close()).resolves.toBeUndefined();
      expect(child.kill).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['event', 'throw'])('does not confirm termination when kill fails via %s', async (failure) => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn();
      const { transport, child } = makeTransport(() => dispose);
      const onClose = vi.fn();
      transport.onClose(onClose);
      child.kill.mockImplementation(() => {
        const error = new Error('kill EPERM');
        if (failure === 'throw') throw error;
        child.emit('error', error);
        return false;
      });
      const closing = transport.close();
      const rejected = expect(closing).rejects.toThrow(/did not confirm exit/);
      await vi.advanceTimersByTimeAsync(8000);
      await rejected;
      expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(onClose).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      child.kill.mockImplementation(() => true);
      const retry = transport.close();
      child.emit('exit', 23, null);
      await vi.advanceTimersByTimeAsync(250);
      await retry;
      expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ code: 23, signal: null }));
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each([2999, 7999])('preserves confirmed exit while draining across the %i ms termination deadline', async (exitAt) => {
    vi.useFakeTimers();
    try {
      const { transport, child } = makeTransport();
      const onClose = vi.fn();
      transport.onClose(onClose);
      const closing = transport.close();
      await vi.advanceTimersByTimeAsync(exitAt);
      const signals = child.kill.mock.calls.map(([signal]) => signal);
      child.emit('exit', 23, null);
      await vi.advanceTimersByTimeAsync(250);
      await closing;
      expect(child.kill.mock.calls.map(([signal]) => signal)).toEqual(signals);
      expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ code: 23, signal: null }));
    } finally { vi.useRealTimers(); }
  });

  it.each(['end', 'close', 'error'])('reports stdout %s as RPC loss without claiming process exit', async (event) => {
    vi.useFakeTimers();
    const dispose = vi.fn();
    const { transport, child } = makeTransport(() => dispose);
    const disconnected = vi.fn();
    const exited = vi.fn();
    transport.onDisconnect?.(disconnected);
    transport.onClose(exited);
    child.stdout.emit(event, new Error('fixture stream error'));
    child.stdout.emit('close');
    await vi.advanceTimersByTimeAsync(250);
    expect(disconnected).toHaveBeenCalledOnce();
    expect(exited).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    await expect(transport.writeLine('{}')).rejects.toThrow(/closed/);
    const closing = transport.close();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', 23, null);
    await closing;
    expect(exited).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('flushes the last JSONL frame before reporting EOF, including to a late subscriber', async () => {
    vi.useFakeTimers();
    const { transport, child } = makeTransport();
    const observed: string[] = [];
    transport.onLine(line => observed.push(line));
    transport.onDisconnect?.(reason => observed.push(reason));
    child.stdout.emit('data', '{"type":"agent_settled"}');
    child.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(250);
    expect(observed).toEqual(['{"type":"agent_settled"}', 'stdout-ended']);
    const late = vi.fn();
    transport.onDisconnect?.(late);
    expect(late).toHaveBeenCalledWith('stdout-ended');
  });

  it('fences writes before a newline-less EOF tail callback without losing the frame or releasing the process', async () => {
    vi.useFakeTimers();
    const dispose = vi.fn();
    const { transport, child } = makeTransport(() => dispose);
    const disconnected = vi.fn();
    const exited = vi.fn();
    const frames: string[] = [];
    let tailWrite: Promise<void> | undefined;
    let fencedAtTail = false;
    child.stdin.write.mockImplementation((_line, callback) => callback());
    transport.onDisconnect?.(disconnected);
    transport.onClose(exited);
    transport.onLine(line => {
      frames.push(line);
      fencedAtTail = transport.isClosed();
      tailWrite = transport.writeLine('{"type":"extension_ui_response"}');
    });
    child.stdout.emit('data', '{"type":"agent_settled"}');
    child.stdout.emit('end');
    await expect(tailWrite).rejects.toThrow(/closed/);
    expect(fencedAtTail).toBe(true);
    expect(child.stdin.write).not.toHaveBeenCalled();
    expect(frames).toEqual(['{"type":"agent_settled"}']);
    expect(disconnected).not.toHaveBeenCalled();
    expect(exited).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(disconnected).toHaveBeenCalledWith('stdout-ended');
    expect(dispose).not.toHaveBeenCalled();
    child.emit('close', 0, null);
    expect(exited).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('reports stdin errors without fabricating an executor exit', async () => {
    vi.useFakeTimers();
    const { transport, child } = makeTransport();
    const disconnected = vi.fn();
    const exited = vi.fn();
    transport.onDisconnect?.(disconnected);
    transport.onClose(exited);
    child.stdin.emit('error', new Error('EPIPE'));
    await vi.advanceTimersByTimeAsync(250);
    expect(disconnected).toHaveBeenCalledWith('stdin-error');
    expect(exited).not.toHaveBeenCalled();
  });

  it('fences stdin immediately but drains stdout until the disconnect confirmation window ends', async () => {
    vi.useFakeTimers();
    const { transport, child } = makeTransport();
    const observed: string[] = [];
    transport.onLine(line => observed.push(JSON.parse(line).type));
    transport.onDisconnect?.(reason => observed.push(reason));
    child.stdin.emit('error', new Error('EPIPE'));
    expect(transport.isClosed()).toBe(true);
    await expect(transport.writeLine('{}')).rejects.toThrow(/closed/);
    expect(child.stdin.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(249);
    child.stdout.emit('data', '{"type":"tool_execution_end"}\n{"type":"message_end"}\n{"type":"agent_settled"}\n');
    expect(observed).toEqual(['tool_execution_end', 'message_end', 'agent_settled']);
    await vi.advanceTimersByTimeAsync(1);
    child.stdout.emit('data', '{"type":"late-frame"}\n');
    expect(observed).toEqual(['tool_execution_end', 'message_end', 'agent_settled', 'stdin-error']);
  });

  it('prioritizes confirmed process exit when stdout ends just before exit', async () => {
    vi.useFakeTimers();
    const { transport, child } = makeTransport();
    const disconnected = vi.fn();
    const exited = vi.fn();
    transport.onDisconnect?.(disconnected);
    transport.onClose(exited);
    child.stdout.emit('end');
    child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(250);
    expect(exited).toHaveBeenCalledWith(expect.objectContaining({ code: 1 }));
    expect(disconnected).not.toHaveBeenCalled();
  });

  it('does not report pipe loss during confirmed-exit drain or explicit close', async () => {
    const { transport, child } = makeTransport();
    const disconnected = vi.fn();
    transport.onDisconnect?.(disconnected);
    const closing = transport.close();
    child.stdout.emit('end');
    child.stdin.emit('error', new Error('EPIPE'));
    child.emit('close', 0, null);
    await closing;
    expect(disconnected).not.toHaveBeenCalled();
  });

  it('writeLine rejects when closed', async () => {
    const { transport, child } = makeTransport();
    child.emit('close', 0, null);
    await expect(transport.writeLine('{"x":1}')).rejects.toThrow(/closed/);
  });

  it('onClose fires exactly once (child close + explicit close race)', async () => {
    const { transport, child } = makeTransport();
    const handler = vi.fn();
    transport.onClose(handler);
    child.emit('close', 0, null);
    await transport.close();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(transport.isClosed()).toBe(true);
  });

  it('explicit close() still notifies onClose (round 40-w1 MEDIUM-2 — closed-before-notify regression)', async () => {
    const { transport, child } = makeTransport();
    const handler = vi.fn();
    transport.onClose(handler);
    const p = transport.close();
    setImmediate(() => child.emit('close', null, null));
    await p;
    expect(handler).toHaveBeenCalledTimes(1);
    expect(transport.isClosed()).toBe(true);
    await expect(transport.writeLine('{"x":1}')).rejects.toThrow(/closed/);
  });

  it('buffers stderr until first handler registers, then drains', () => {
    const { transport, child } = makeTransport();
    child.stderr.emit('data', Buffer.from('line1\n'));
    child.stderr.emit('data', Buffer.from('line2\n'));
    const handler = vi.fn();
    transport.onStderr?.(handler);
    expect(handler).toHaveBeenCalledWith('line1');
    expect(handler).toHaveBeenCalledWith('line2');
  });

  it('drains exit tail frames before notifying executor loss, even without pipe EOF', async () => {
    vi.useFakeTimers();
    try {
      const { transport, child } = makeTransport();
      const observed: string[] = [];
      transport.onLine(line => observed.push(line));
      transport.onClose(info => observed.push(`exit:${info.code}`));
      child.emit('exit', 23, null);
      await expect(transport.writeLine('{}')).rejects.toThrow(/closed/);
      child.stdout.emit('data', '{"type":"message_end"}\n{"type":"agent_settled"}\n');
      expect(observed).toEqual(['{"type":"message_end"}', '{"type":"agent_settled"}']);
      await vi.advanceTimersByTimeAsync(250);
      expect(observed.at(-1)).toBe('exit:23');
      child.stdout.emit('data', '{"type":"late-descendant-output"}\n');
      child.emit('close', 23, null);
      expect(observed).toHaveLength(3);
      expect(child.kill).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('close racing executor exit reuses the same drain (close first: %s)', async (closeFirst) => {
    vi.useFakeTimers();
    try {
      const { transport, child } = makeTransport();
      const onClose = vi.fn();
      transport.onClose(onClose);
      let closing: Promise<void>;
      if (closeFirst) {
        closing = transport.close();
        child.emit('exit', null, 'SIGTERM');
      } else {
        child.emit('exit', 23, null);
        closing = transport.close();
      }
      await vi.advanceTimersByTimeAsync(249);
      expect(onClose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith(expect.objectContaining(closeFirst
        ? { code: null, signal: 'SIGTERM' } : { code: 23, signal: null }));
      expect(child.kill.mock.calls).toEqual(closeFirst ? [['SIGTERM']] : []);
      await vi.advanceTimersByTimeAsync(8000);
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    } finally { vi.useRealTimers(); }
  });
});

describe('attachJsonlReader', () => {
  function makeStream() {
    return new PassThrough();
  }

  it('splits lines across chunk boundaries (UTF-8 safe)', () => {
    const stream = makeStream();
    const lines: string[] = [];
    attachJsonlReader(stream, (l) => lines.push(l));
    const buf = Buffer.from('{"m":"你好"}\n{"m":"x"}\n', 'utf8');
    stream.emit('data', buf.subarray(0, 8));
    stream.emit('data', buf.subarray(8));
    expect(lines).toEqual(['{"m":"你好"}', '{"m":"x"}']);
  });

  it('flushes remaining buffer on end (no trailing newline)', () => {
    const stream = makeStream();
    const lines: string[] = [];
    attachJsonlReader(stream, (l) => lines.push(l));
    stream.emit('data', '{"a":1}');
    stream.emit('end');
    expect(lines).toEqual(['{"a":1}']);
  });

  it('strips trailing CR (CRLF tolerance)', () => {
    const stream = makeStream();
    const lines: string[] = [];
    attachJsonlReader(stream, (l) => lines.push(l));
    stream.emit('data', '{"a":1}\r\n');
    expect(lines).toEqual(['{"a":1}']);
  });

  it('discards an oversized unterminated line through its newline, then resumes (round 21 H-3)', () => {
    const stream = makeStream();
    const lines: string[] = [];
    const oversized = vi.fn();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    attachJsonlReader(stream, (l) => lines.push(l), oversized);
    const big = 'a'.repeat(16 * 1024 * 1024 + 100);
    stream.emit('data', big);
    stream.emit('data', 'residual-base64-fragment\n{"ok":1}\n');
    expect(lines).toEqual(['{"ok":1}']);
    expect(oversized).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('does not emit leftover bytes of an oversized complete line as JSON', () => {
    const stream = makeStream();
    const lines: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    attachJsonlReader(stream, (l) => lines.push(l));
    const oversized = `${'a'.repeat(16 * 1024 * 1024 + 50)}\n{"ok":1}\n`;
    stream.emit('data', oversized);
    expect(lines).toEqual(['{"ok":1}']);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('frames lines spread over many newline-free chunks and enforces the limit on their accumulated length', () => {
    const stream = makeStream();
    const lines: string[] = [];
    const oversized = vi.fn();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    attachJsonlReader(stream, (l) => lines.push(l), oversized);

    const line = Buffer.from(`{"m":"${'你好'.repeat(5000)}"}\r\n`, 'utf8');
    for (let offset = 0; offset < line.length; offset += 7) stream.emit('data', line.subarray(offset, offset + 7));
    expect(lines).toEqual([`{"m":"${'你好'.repeat(5000)}"}`]);

    const block = 'b'.repeat(64 * 1024);
    for (let i = 0; i < 257; i += 1) stream.emit('data', block);
    expect(oversized).toHaveBeenCalledOnce();
    stream.emit('data', `${block}\n{"ok":2}\n{"tail":`);
    stream.emit('data', '3}');
    stream.emit('end');
    expect(lines.slice(1)).toEqual(['{"ok":2}', '{"tail":3}']);
    warnSpy.mockRestore();
  });

  it('does not crash on stream error (round 21 M-1)', () => {
    const stream = makeStream();
    attachJsonlReader(stream, () => {});
    expect(() => stream.emit('error', new Error('boom'))).not.toThrow();
  });
});
