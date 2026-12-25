import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

import { AppServerClient } from './client.js';
import { createStdioTransport } from './stdioTransport.js';
import { AppServerHost, CodexNativeInitializationStoppedError } from './host.js';
import type { Logger } from '../../../interfaces/logger.js';

function makeEmitterStream() {
  const stream = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  stream.setEncoding = vi.fn();
  return stream;
}

function makeChild(pid = 4321) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: PassThrough;
    stderr: ReturnType<typeof makeEmitterStream>;
    stdin: EventEmitter & {
      writable: boolean;
      writableEnded: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    exitCode: number | null;
    signalCode: string | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = makeEmitterStream();
  child.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    writableEnded: false,
    write: vi.fn((_line, _encoding, callback: (error?: Error) => void) => {
      callback();
      return true;
    }),
    end: vi.fn(() => { child.stdin.writableEnded = true; }),
  });
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.spawn.mockReset();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('Codex app-server stdout framing', () => {
  function setup() {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: 'codex' });
    return { child, transport };
  }

  it('delivers the same ordered frames at every UTF-8 split, including before subscription', () => {
    const lines = ['{"text":"\u2028\u2028\u2029\u{1f642}"}', '', '{"id":2}'];
    const bytes = Buffer.from(lines.join('\r\n') + '\n');
    for (let cut = 0; cut <= bytes.length; cut++) {
      const { child, transport } = setup();
      child.stdout.write(bytes.subarray(0, cut));
      const received: string[] = [];
      transport.onLine(line => received.push(line));
      child.stdout.write(bytes.subarray(cut));
      expect(received).toEqual(lines);
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    }
  });

  it('drains the final unterminated frame once at EOF after exit', async () => {
    const { child, transport } = setup();
    const received: string[] = [];
    transport.onLine(line => received.push(line));
    transport.onClose(() => received.push('closed'));
    child.stdout.write('first\nla');
    child.emit('exit', 0, null);
    const ended = once(child.stdout, 'end');
    child.stdout.end('st');
    await ended;
    expect(received).toEqual(['first', 'last']);
    child.emit('close', 0, null);
    expect(received).toEqual(['first', 'last', 'closed']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes byte by byte without losing Unicode or exposing malformed frames', async () => {
    const { child, transport } = setup();
    const warn = vi.fn();
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn, error() {}, fatal() {}, child: () => logger };
    const client = new AppServerClient({ createTransport: () => transport, logger, maxLineBytes: 128 });
    client.start();
    const resume = client.request('thread/resume', {}, { timeoutMs: 100 });
    const result = { thread: { text: 'a\u2028\u2028b\u2029\u{1f642}\u2029' } };
    const frame = JSON.stringify({ id: 1, result });
    const onLine = vi.fn();
    transport.onLine(onLine);
    for (const byte of Buffer.from(frame + '\r\n')) child.stdout.write(Buffer.of(byte));
    expect(onLine).toHaveBeenCalledExactlyOnceWith(frame);
    await expect(resume).resolves.toEqual(result);
    expect(warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const oversized = client.request('thread/resume');
    const next = client.request('model/list');
    const invalid = 'private-marker';
    child.stdout.write(invalid + '\n');
    expect(warn).toHaveBeenCalledExactlyOnceWith('invalid JSON line', { bytes: Buffer.byteLength(invalid) });
    const unknown = JSON.stringify({ text: invalid });
    child.stdout.write(unknown + '\n');
    expect(warn).toHaveBeenLastCalledWith('unrecognized incoming message', { bytes: Buffer.byteLength(unknown) });
    child.stdout.write(JSON.stringify({ id: 2, result: '\u2028'.repeat(150) }) + '\n{"id":3,"result":[]}\n');
    await expect(oversized).rejects.toMatchObject({ name: 'AppServerMessageTooLargeError' });
    await expect(next).resolves.toEqual([]);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });
});

describe('Codex app-server stdout line limit', () => {
  it.each([1, 7, 4096])('keeps only both ends of an oversized frame in %i-byte chunks and delivers its neighbours', (size) => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: 'codex', exclusiveReader: true });
    const onLine = vi.fn();
    transport.readBoundedLines!(onLine, { maxBytes: 32, peekChars: 8 });
    const frame = 'HEAD:\u2028\u{1f642}' + '\u4e2d\u2029'.repeat(2_000) + '\u{1f642}\u2028:TAIL';
    const bytes = Buffer.from('before\r\n' + frame + '\r\nafter\n');
    for (let i = 0; i < bytes.length; i += size) child.stdout.write(bytes.subarray(i, i + size));
    expect(onLine).toHaveBeenCalledTimes(3);
    expect(onLine.mock.calls[0]).toEqual(['before']);
    expect(onLine.mock.calls[2]).toEqual(['after']);
    const [sample, length] = onLine.mock.calls[1]!;
    expect(length).toBe(Buffer.byteLength(frame));
    expect(sample.length).toBeLessThanOrEqual(33);
    expect(sample.slice(0, 8)).toBe(frame.slice(0, 8));
    expect(sample.slice(-8)).toBe(frame.slice(-8));
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });

  it('rejects only the oversized response and still accepts a multibyte response at the limit', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
    const text = '\u4e2d'.repeat(9_000);
    const exact = JSON.stringify({ id: 1, result: text });
    const client = new AppServerClient({
      createTransport: () => createStdioTransport({ binaryPath: 'codex', exclusiveReader: true }), logger, maxLineBytes: Buffer.byteLength(exact),
    });
    client.start();
    const first = client.request('thread/read');
    const second = client.request('thread/resume');
    const third = client.request('model/list');
    const large = JSON.stringify({ id: 2, result: text + '\u4e2d' });
    const rejected = expect(second).rejects.toMatchObject({
      name: 'AppServerMessageTooLargeError', method: 'thread/resume', length: Buffer.byteLength(large), limit: Buffer.byteLength(exact),
    });
    const bytes = Buffer.from([exact, large, '{"id":3,"result":[]}', ''].join('\r\n'));
    for (let i = 0; i < bytes.length; i += 101) child.stdout.write(bytes.subarray(i, i + 101));
    await expect(first).resolves.toBe(text);
    await rejected;
    await expect(third).resolves.toEqual([]);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });

  it('applies the byte limit to frames written before the exclusive reader attaches', () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: 'codex', exclusiveReader: true });
    const frame = 'head' + '中'.repeat(4096) + 'tail';
    const onLine = vi.fn();
    child.stdout.write(frame + '\r\nnext\n');
    transport.readBoundedLines!(onLine, { maxBytes: 16, peekChars: 4 });
    expect(onLine.mock.calls).toEqual([['headtail', Buffer.byteLength(frame)], ['next']]);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });

  it('preserves both ends of an oversized notification and the next frame', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
    const onOversizedNotification = vi.fn(() => true);
    const client = new AppServerClient({
      createTransport: () => createStdioTransport({ binaryPath: 'codex', exclusiveReader: true }),
      logger, maxLineBytes: 128, onOversizedNotification,
    });
    client.start();
    const listener = vi.fn();
    client.onNotification('item/completed', listener);
    const read = client.request('thread/read');
    const line = JSON.stringify({
      method: 'item/completed',
      params: {
        item: { type: 'fileChange', id: 'patch-1', diff: '文\u2028'.repeat(8192) },
        threadId: 'thread-1', turnId: 'turn-1',
      },
    });
    for (let i = 0; i < line.length; i += 73) child.stdout.write(line.slice(i, i + 73));
    child.stdout.write('\r');
    expect(onOversizedNotification).not.toHaveBeenCalled();
    child.stdout.write('\n{"id":1,"result":"ok"}\n');
    await expect(read).resolves.toBe('ok');
    expect(listener).not.toHaveBeenCalled();
    expect(onOversizedNotification).toHaveBeenCalledExactlyOnceWith({
      method: 'item/completed', itemType: 'fileChange', itemId: 'patch-1',
      threadId: 'thread-1', turnId: 'turn-1', length: Buffer.byteLength(line),
    });
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });

  it('refuses to share an exclusive reader', () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: 'codex', exclusiveReader: true });
    const reader = vi.fn();
    transport.readBoundedLines!(reader, { maxBytes: 32, peekChars: 8 });
    expect(() => transport.onLine(() => {})).toThrow('exclusive reader');
    expect(() => transport.readBoundedLines!(() => {}, { maxBytes: 8, peekChars: 2 })).toThrow('exclusive reader');
    child.stdout.write('next\n');
    expect(reader).toHaveBeenCalledExactlyOnceWith('next');
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });

  it.each(['beside', 'after', 'midline'])('delivers whole lines to shared listeners %s a limited client', async (scenario) => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
    const inner = createStdioTransport({ binaryPath: 'codex' });
    let detach = (): void => {};
    const client = new AppServerClient({
      createTransport: () => ({ ...inner, onLine: (...args: Parameters<typeof inner.onLine>) => (detach = inner.onLine(...args)) }),
      logger, maxLineBytes: 64,
    });
    client.start();
    const frame = JSON.stringify({ id: 9, result: '\u4e2d'.repeat(20_000) });
    const shared = vi.fn();
    if (scenario === 'after') detach();
    if (scenario !== 'midline') inner.onLine(shared);
    child.stdout.write(frame.slice(0, 15_000));
    if (scenario === 'midline') {
      detach();
      inner.onLine(shared);
    }
    child.stdout.write(frame.slice(15_000) + '\r\nnext\n');
    expect(shared.mock.calls).toEqual([[frame], ['next']]);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });
});

describe('createStdioTransport process observer', () => {
  it.each(['exit', 'pending', 'stdout', 'signal', 'other-error', 'different-path'])('classifies only a confirmed pre-protocol SQLite exit (%s)', (scenario) => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: 'codex' });
    const error = scenario === 'other-error' ? 'Error: failed to load configuration: revoked'
      : `Error: failed to initialize sqlite state runtime under /synthetic: failed to initialize state runtime at ${scenario === 'different-path' ? '/other' : '/synthetic'}`;
    child.stderr.emit('data', `${error}\n`);
    if (scenario === 'stdout') child.stdout.emit('data', '{}');
    expect(transport.nativeSqliteInitializationFailed?.()).toBe(false);
    if (scenario !== 'pending') {
      child.emit('exit', 1, scenario === 'signal' ? 'SIGTERM' : null);
      expect(transport.nativeSqliteInitializationFailed?.()).toBe(false);
      child.emit('close', 1, scenario === 'signal' ? 'SIGTERM' : null);
    }
    expect(transport.nativeSqliteInitializationFailed?.()).toBe(scenario === 'exit');
  });
  it.each(['/synthetic/db', String.raw`C:\synthetic\db`])('drains split fatal output after physical exit (%s)', async (home) => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const disposed = vi.fn();
    const transport = createStdioTransport({ binaryPath: 'codex', onProcessSpawned: () => disposed });
    const closed = vi.fn();
    const stderr = vi.fn();
    transport.onClose(closed);
    transport.onStderr?.(stderr);
    child.stderr.emit('data', `diagnostic\r\nError: failed to initialize sqlite state runtime under ${home}: failed to initialize state runtime at `);
    child.emit('exit', 1, null);
    expect(disposed).toHaveBeenCalledOnce();
    expect(closed).not.toHaveBeenCalled();
    expect(child.stdout.readableFlowing).toBe(true);
    child.stderr.emit('data', home + '\r');
    child.emit('close', 1, null);
    expect(stderr).toHaveBeenLastCalledWith(`Error: failed to initialize sqlite state runtime under ${home}: failed to initialize state runtime at ${home}`);
    expect(closed).toHaveBeenCalledOnce();
    expect(transport.nativeSqliteInitializationFailed?.()).toBe(true);
    await transport.close('strict cleanup');
    expect(transport.nativeSqliteInitializationFailed?.()).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['stdout', 'cancel', 'drain-timeout'])('refuses recovery when %s arrives between exit and drain', async (scenario) => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: 'codex', outputDrainMs: 25 });
    const closed = vi.fn();
    transport.onClose(closed);
    child.stderr.emit('data', 'Error: failed to initialize sqlite state runtime under /x: failed to initialize state runtime at /x');
    child.emit('exit', 1, null);
    expect(closed).not.toHaveBeenCalled();
    if (scenario === 'stdout') child.stdout.emit('data', '{}');
    if (scenario === 'cancel') await transport.close('initialize timeout / cancellation');
    if (scenario === 'drain-timeout') await vi.advanceTimersByTimeAsync(25);
    child.emit('close', 1, null);
    expect(transport.nativeSqliteInitializationFailed?.()).toBe(false);
    expect(closed).toHaveBeenCalledOnce();
    await transport.close();
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels recovery when the drained stderr callback closes synchronously', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: 'codex' });
    transport.onStderr?.(() => { void transport.close('callback cancelled startup'); });
    const closed = vi.fn();
    transport.onClose(closed);
    child.stderr.emit('data', 'Error: failed to initialize sqlite state runtime under /x: failed to initialize state runtime at /x');
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    expect(transport.nativeSqliteInitializationFailed?.()).toBe(false);
    expect(closed).toHaveBeenCalledExactlyOnceWith({ reason: 'callback cancelled startup' });
    await transport.close();
  });

  it('starts the app-server without a visible Windows console', () => {
    mocks.spawn.mockReturnValue(makeChild());

    createStdioTransport({ binaryPath: '/codex', cwd: '/workspace' });

    expect(mocks.spawn).toHaveBeenCalledWith(
      '/codex',
      ['app-server'],
      expect.objectContaining({
        cwd: '/workspace',
        shell: false,
        windowsHide: true,
      }),
    );
  });

  it('close 先 EOF，真正退出前保持进程登记和 stdout 排空，并发调用共享完成', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const dispose = vi.fn();
    const onProcessSpawned = vi.fn(() => dispose);
    const transport = createStdioTransport({ binaryPath: '/codex', onProcessSpawned });

    expect(onProcessSpawned).toHaveBeenCalledWith(4321, child);
    const onClose = vi.fn();
    const onLine = vi.fn();
    transport.onClose(onClose);
    transport.onLine(onLine);
    const closing = transport.close();
    expect(transport.close()).toBe(closing);
    const settled = vi.fn();
    void closing.then(settled);
    await vi.advanceTimersByTimeAsync(100);
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    expect(child.stdout.readableFlowing).toBe(true);
    child.stdout.write('late response\n');
    expect(onLine).not.toHaveBeenCalled();
    await expect(transport.writeLine('new request')).rejects.toThrow('after close');
    child.emit('exit', 0, null);
    await closing;
    expect(onClose).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(child.stdout.listenerCount('data')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('自然退出时清理；随后 close 不重复清理', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const dispose = vi.fn();
    const transport = createStdioTransport({
      binaryPath: '/codex',
      onProcessSpawned: () => dispose,
    });

    child.emit('exit', 0, null);
    await transport.close();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('观察器抛错不影响 transport 启动', () => {
    mocks.spawn.mockReturnValue(makeChild());
    expect(() => createStdioTransport({
      binaryPath: '/codex',
      onProcessSpawned: () => {
        throw new Error('observer failed');
      },
    })).not.toThrow();
  });
});

describe('production stdio initialization recovery', () => {
  it.each(['recover', 'exhaust', 'timeout'])('keeps drain classification and the three-process budget on %s', async (scenario) => {
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
    const children: ReturnType<typeof makeChild>[] = [];
    const requests: string[][] = [];
    mocks.spawn.mockImplementation(() => {
      const child = makeChild(4321 + children.length);
      const index = children.length;
      children.push(child); requests.push([]);
      child.stdin.end.mockImplementation(() => { child.emit('exit', 0, null); child.emit('close', 0, null); });
      child.stdin.write.mockImplementation((line: string, _encoding: string, done: () => void) => {
        const rpc = JSON.parse(line);
        if (rpc.method) requests[index].push(rpc.method);
        queueMicrotask(() => {
          if (index === 2 && scenario === 'recover') {
            if (rpc.id != null) child.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + '\n');
          } else if (rpc.method === 'initialize') {
            child.stderr.emit('data', 'Error: failed to initialize sqlite state runtime under /x: failed to initialize state runtime at ');
            child.emit('exit', 1, null);
            setTimeout(() => { child.stderr.emit('data', '/x'); child.emit('close', 1, null); }, 20);
          }
        });
        done(); return true;
      });
      return child;
    });
    const host = new AppServerHost({ logger, clientInfo: { name: 'test', version: '0' },
      createTransport: () => createStdioTransport({ binaryPath: 'codex' }),
    });
    const started = scenario === 'timeout' ? host.ensureStartedWithTimeout(10, 'test') : host.ensureStarted();
    const result = scenario === 'recover' ? expect(started).resolves.toBeDefined()
      : scenario === 'exhaust' ? expect(started).rejects.toBeInstanceOf(CodexNativeInitializationStoppedError)
        : expect(started).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(children).toHaveLength(scenario === 'timeout' ? 1 : 3);
    if (scenario === 'recover') {
      await host.request('thread/start');
      children[0].emit('exit', 1, null); children[0].emit('close', 1, null);
      expect(host.hasStarted).toBe(true);
      expect(requests).toEqual([['initialize'], ['initialize'], ['initialize', 'thread/start']]);
    } else expect(requests.every(methods => methods.every(method => method === 'initialize'))).toBe(true);
    await host.retire();
  });
});

describe('close() 强杀兜底 (#3699)', () => {
  it('SIGTERM 后进程未退出 → 宽限期到点补 SIGKILL(卡死 app-server 不再活体泄漏)', async () => {
    vi.useFakeTimers();
    try {
      const child = makeChild();
      mocks.spawn.mockReturnValue(child);
      const transport = createStdioTransport({ binaryPath: '/codex' });

      const closing = transport.close();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      child.emit('exit', null, 'SIGKILL');
      await closing;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('宽限期内正常退出 → 不发 SIGKILL', async () => {
    vi.useFakeTimers();
    try {
      const child = makeChild();
      mocks.spawn.mockReturnValue(child);
      const transport = createStdioTransport({ binaryPath: '/codex' });

      const closing = transport.close();
      await vi.advanceTimersByTimeAsync(1_500);
      child.signalCode = 'SIGTERM';
      child.emit('exit', null, 'SIGTERM');
      await closing;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('close() 前已退出 → 全程不发信号', async () => {
    vi.useFakeTimers();
    try {
      const child = makeChild();
      mocks.spawn.mockReturnValue(child);
      const transport = createStdioTransport({ binaryPath: '/codex' });

      child.exitCode = 0;
      child.emit('exit', 0, null);
      await transport.close();
      vi.advanceTimersByTime(5_000);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('发送信号失败且无法确认退出时拒绝关闭，不冒充已释放进程', async () => {
    const child = makeChild();
    child.kill.mockImplementation(() => { throw new Error('kill denied'); });
    mocks.spawn.mockReturnValue(child);
    const dispose = vi.fn();
    const transport = createStdioTransport({ binaryPath: '/codex', onProcessSpawned: () => dispose });
    const onClose = vi.fn();
    transport.onClose(onClose);
    const closing = transport.close();
    const failure = expect(closing).rejects.toThrow('Codex runtime cleanup failed: app-server exit was not confirmed after SIGKILL');
    await vi.advanceTimersByTimeAsync(3_000);
    await failure;
    const retry = transport.close();
    expect(transport.close()).toBe(retry);
    const retryFailure = expect(retry).rejects.toThrow('exit was not confirmed after SIGKILL');
    await vi.advanceTimersByTimeAsync(3_000);
    await retryFailure;
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL'], ['SIGTERM'], ['SIGKILL']]);
    expect(dispose).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const recovery = transport.close();
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(transport.writeLine('closed')).rejects.toThrow('after close');
    child.emit('exit', null, 'SIGKILL');
    await recovery;
    expect(dispose).toHaveBeenCalledOnce();
    await expect(transport.close()).resolves.toBeUndefined();
    await expect(transport.close()).resolves.toBeUndefined();
    await expect(closing).rejects.toThrow('Codex runtime cleanup failed: app-server exit was not confirmed after SIGKILL');
    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledTimes(5);
    expect(onClose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stdin 错误不冒充进程退出，仍执行 EOF 和强杀收尾', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: '/codex' });
    child.stdin.emit('error', new Error('EPIPE'));
    const closing = transport.close();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('exit', null, 'SIGKILL');
    await closing;
  });

  it('spawn 失败没有子进程，不等待或发送信号', async () => {
    const child = makeChild();
    Object.assign(child, { pid: undefined });
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: '/missing-codex' });
    child.emit('error', new Error('ENOENT'));
    await transport.close();
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('onClose 同步重入也不会提前完成或重复关闭', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const transport = createStdioTransport({ binaryPath: '/codex' });
    let reentered: Promise<void> | undefined;
    transport.onClose(() => { reentered = transport.close(); });
    const closing = transport.close();
    expect(reentered).toBe(closing);
    await vi.advanceTimersByTimeAsync(1);
    child.emit('exit', 0, null);
    await closing;
    expect(child.stdin.end).toHaveBeenCalledOnce();
  });
});
