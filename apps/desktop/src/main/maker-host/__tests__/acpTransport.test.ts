import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConsoleLogger } from '@cindy/maker-core';
import type { NodeWorkerProcess } from '../../cindy-brain/nodeRuntimeBroker.js';
import { createAcpProcessTransport } from '../acp-transport.js';

function fakeProcess(options: { exitOnStdinEnd?: boolean; exitOnKill?: 'SIGTERM' | 'SIGKILL' | 'never' } = {}) {
  const events = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdinWrites: string[] = [];
  const controls: unknown[] = [];
  const kills: Array<string | undefined> = [];
  const exit = (code: number | null) => events.emit('exit', code, null);
  const proc = {
    stdin: { destroyed: false, write: (chunk: string) => { stdinWrites.push(chunk); return true; } },
    stdout,
    stderr,
    on(event: string, listener: (...args: unknown[]) => void) { events.on(event, listener); return proc; },
    once(event: string, listener: (...args: unknown[]) => void) { events.once(event, listener); return proc; },
    kill(signal?: string) {
      kills.push(signal);
      const exitOn = options.exitOnKill ?? 'SIGTERM';
      if (exitOn !== 'never' && (exitOn === 'SIGTERM' || signal === 'SIGKILL')) queueMicrotask(() => exit(null));
      return true;
    },
    sendControl(message: unknown) {
      controls.push(message);
      if (options.exitOnStdinEnd) queueMicrotask(() => exit(0));
      return true;
    },
  };
  return { proc: proc as unknown as NodeWorkerProcess, stdout, stderr, stdinWrites, controls, kills, exit };
}

const logger = createConsoleLogger('acp-transport-test');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createAcpProcessTransport', () => {
  it('frames writes as base64 lines and splits stdout chunks into whole lines', () => {
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    const lines: string[] = [];
    transport.onLine((line) => lines.push(line));

    transport.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
    expect(Buffer.from(fake.stdinWrites[0]!, 'base64').toString('utf8')).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');

    const bytes = Buffer.from('{"text":"你好"}\r\n{"b":1}\n', 'utf8');
    fake.stdout.emit('data', bytes.subarray(0, 11));
    fake.stdout.emit('data', bytes.subarray(11));
    expect(lines).toEqual(['{"text":"你好"}', '{"b":1}']);
  });

  it('splits an oversized ACP line into base64 frames the worker accepts', () => {
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    const line = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { content: [{ type: 'image', data: 'A'.repeat(1_800_000) }] },
    });
    transport.write(line);

    expect(fake.stdinWrites.length).toBeGreaterThan(1);
    for (const frame of fake.stdinWrites) expect(frame.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    const decoded = Buffer.concat(fake.stdinWrites.map((frame) => Buffer.from(frame, 'base64')));
    expect(decoded.equals(Buffer.from(`${line}\n`, 'utf8'))).toBe(true);
  });

  it('reports an endpoint exit as peer-exited and refuses later writes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = new Promise((resolve) => transport.onClose(resolve));
    fake.stderr.emit('data', Buffer.from('dsh: model not configured\n'));
    fake.exit(1);
    await expect(closed).resolves.toEqual({ reason: 'peer-exited', detail: 'exit 1' });
    expect(() => transport.write('{}')).toThrow('not running');
  });

  it.each([
    ['timeout', 'service_unavailable: 连接共享服务超时，请稍后重试', 3, true],
    ['unknown exit 3', '', 3, false],
    ['permissions', 'service_unavailable: permission denied', 3, false],
    ['working directory', 'working directory is missing', 3, false],
    ['stale diagnostic', 'service_unavailable: 连接共享服务超时，请稍后重试\npermission denied', 3, false],
    ['ordinary exit', 'service_unavailable: 连接共享服务超时，请稍后重试', 0, false],
    ['plugin update', 'service_unavailable: 连接共享服务超时，请稍后重试', 3, false],
    ['another harness', 'service_unavailable: 连接共享服务超时，请稍后重试', 3, false],
    ['redacted', 'service_unavailable: 连接共享服务超时，请稍后重试', 3, false],
  ] as const)('classifies the terminating Doubao shared-service diagnostic: %s', async (mode, line, code, marked) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = fakeProcess();
    if (mode === 'plugin update') fake.proc.hostStopReason = 'plugin-update';
    fake.proc.redactStderr = mode === 'redacted';
    const key = mode === 'another harness' ? 'other:acp' : '_root__doubao-cindy-acp:doubao';
    const transport = createAcpProcessTransport(fake.proc, logger, key);
    const closed = vi.fn();
    transport.onClose(closed);
    const bytes = Buffer.from(line + '\r\n');
    fake.stderr.emit('data', bytes.subarray(0, 22));
    fake.stderr.emit('data', bytes.subarray(22));
    fake.exit(code);
    expect(closed.mock.calls[0]?.[0]?.startupFailure).toBe(marked ? 'shared-service-timeout' : undefined);
  });

  it('close() ends stdin and resolves only after the endpoint exited', async () => {
    const fake = fakeProcess({ exitOnStdinEnd: true });
    fake.proc.hostStopReason = 'plugin-update';
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = new Promise((resolve) => transport.onClose(resolve));
    await transport.close();
    expect(fake.controls).toEqual([{ type: 'stdin-end' }]);
    expect(fake.kills).toEqual([]);
    await expect(closed).resolves.toEqual({ reason: 'closed-by-client', detail: 'exit 0' });
  });

  it('escalates to terminate and force-kill, and fails when no exit is ever confirmed', async () => {
    vi.useFakeTimers();
    const stubborn = fakeProcess({ exitOnKill: 'SIGKILL' });
    const stubbornClose = createAcpProcessTransport(stubborn.proc, logger).close();
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(stubbornClose).resolves.toBeUndefined();
    expect(stubborn.kills).toEqual([undefined, 'SIGKILL']);

    const stuck = fakeProcess({ exitOnKill: 'never' });
    const stuckClose = createAcpProcessTransport(stuck.proc, logger).close();
    const outcome = expect(stuckClose).rejects.toThrow('did not exit');
    await vi.advanceTimersByTimeAsync(9_000);
    await outcome;
  });
});
