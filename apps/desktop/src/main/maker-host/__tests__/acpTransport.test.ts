import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AcpAgent, AcpConnectionClosedError, AgentStartupCleanupPendingError, AgentStartupStoppedError, createConsoleLogger, openAcpSession, type AgentEvent,
} from '@cindy/maker-core';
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

async function openEndpoint(supportsClose = false) {
  const fake = fakeProcess({ exitOnKill: 'never' });
  const write = fake.proc.stdin.write;
  const prompts: number[] = [];
  fake.proc.stdin.write = chunk => {
    const { id, method } = JSON.parse(Buffer.from(chunk, 'base64').toString('utf8'));
    if (method === 'session/prompt') prompts.push(id);
    else if (id !== undefined && method !== 'session/close') {
      const result = method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: supportsClose ? { sessionCapabilities: { close: {} } } : {}, authMethods: [] }
        : { sessionId: 'session-1', configOptions: [] };
      queueMicrotask(() => fake.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'));
    }
    return write(chunk);
  };
  const transport = createAcpProcessTransport(fake.proc, logger);
  const session = await openAcpSession({ transport, cwd: '/work', clientInfo: { name: 'cindy', version: 'test' } });
  const events: AgentEvent[] = [];
  const ended = (async () => { for await (const event of session.events()) events.push(event); })();
  return { ...fake, prompts, session, events, ended, transport };
}

describe('ACP stdout EOF', () => {
  it.each(['cancel', 'close'])('allows session/%s to finish the process during the grace period', async action => {
    vi.useFakeTimers();
    const endpoint = await openEndpoint(action === 'close');
    const closed = vi.fn();
    endpoint.transport.onClose(closed);
    if (action === 'cancel') {
      await endpoint.session.send({ type: 'user', content: 'first' });
      await vi.advanceTimersByTimeAsync(0);
    }
    endpoint.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(50);
    const done = action === 'cancel' ? endpoint.session.abort() : endpoint.session.close();
    await vi.advanceTimersByTimeAsync(40);
    const last = Buffer.from(endpoint.stdinWrites.at(-1)!, 'base64').toString('utf8');
    expect(JSON.parse(last).method).toBe('session/' + action);
    expect(closed).not.toHaveBeenCalled();
    endpoint.exit(0);
    expect(closed).toHaveBeenCalledWith({ reason: 'peer-exited', detail: 'exit 0' });
    await done;
    await endpoint.ended;
    await vi.advanceTimersByTimeAsync(3_500);
    expect(closed).toHaveBeenCalledOnce();
    expect(endpoint.kills).toEqual([]);
    expect(endpoint.controls).toEqual([]);
  });

  it('rejects prompts and contains failed control writes without extending the deadline', async () => {
    vi.useFakeTimers();
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = vi.fn();
    transport.onClose(closed);
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(50);
    const write = vi.spyOn(fake.proc.stdin, 'write').mockImplementation(() => { throw new Error('closed pipe'); });
    expect(() => transport.write('{"method":"session/prompt"}')).toThrow('not running');
    expect(write).not.toHaveBeenCalled();
    expect(() => transport.write('{"method":"session/cancel"}')).not.toThrow();
    expect(write).toHaveBeenCalledOnce();
    expect(closed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'protocol-error' }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.kills).toEqual([undefined]);
    expect(closed).toHaveBeenCalledOnce();
  });

  it.each([120, 450])('keeps the startup failure and final diagnostic when exit follows EOF by %i ms', async delay => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger, '_root__doubao-cindy-acp:doubao');
    const closed = vi.fn();
    transport.onClose(closed);
    const opening = openAcpSession({ transport, cwd: '/work', clientInfo: { name: 'cindy', version: 'test' } })
      .catch(error => error);
    const diagnostic = 'service_unavailable: 连接共享服务超时，请稍后重试\n';
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(delay - 20);
    fake.stderr.emit('data', diagnostic);
    await vi.advanceTimersByTimeAsync(20);
    fake.exit(3);
    const info = { reason: 'peer-exited', detail: 'exit 3', startupFailure: 'shared-service-timeout' };
    expect(await opening).toMatchObject({ info });
    expect(closed).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledWith(info);
    expect(warn).toHaveBeenCalledWith('acp endpoint exited', { detail: 'exit 3', stderrTail: diagnostic });
    expect(fake.controls).toHaveLength(delay > 250 ? 1 : 0);
    expect(fake.kills).toEqual([]);
  });

  it('preserves local startup recovery across EOF between initialize and session/new', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger, '_root__doubao-cindy-acp:doubao');
    const agent = new AcpAgent({
      auth: {
        getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {}, getAuthEnv: async () => ({}),
      },
      runtimeConfig: {}, binaryPath: '', logger,
      clientInfo: { name: 'cindy', version: 'test' },
      endpoints: { connect: async () => transport },
    });
    const opening = agent.startSession({ workingDir: '/work', model: '', providerId: 'acp-plugin:fixture:agent' })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const { id } = JSON.parse(Buffer.from(fake.stdinWrites[0]!, 'base64').toString('utf8'));
    const result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
    fake.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(450);
    fake.stderr.emit('data', 'service_unavailable: 连接共享服务超时，请稍后重试\n');
    fake.exit(3);
    const failure = await opening;
    expect(failure).toBeInstanceOf(AgentStartupStoppedError);
    const cause = (failure as AgentStartupStoppedError).cause;
    expect(cause).toBeInstanceOf(AcpConnectionClosedError);
    expect(cause).toMatchObject({
      info: { reason: 'peer-exited', detail: 'exit 3', startupFailure: 'shared-service-timeout' },
    });
    expect(fake.stdinWrites).toHaveLength(1);
  });

  it('keeps a client close distinct while waiting for a startup exit', async () => {
    vi.useFakeTimers();
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = vi.fn();
    transport.onClose(closed);
    const opening = openAcpSession({ transport, cwd: '/work', clientInfo: { name: 'cindy', version: 'test' } })
      .catch(error => error);
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(300);
    const stopping = transport.close();
    fake.exit(3);
    await stopping;
    expect(await opening).toMatchObject({ info: { reason: 'closed-by-client' } });
    expect(fake.controls).toHaveLength(1);
    expect(closed).toHaveBeenCalledOnce();
  });

  it('bounds the startup wait even when the process ignores stdin ending and both signals', async () => {
    vi.useFakeTimers();
    const fake = fakeProcess({ exitOnKill: 'never' });
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = vi.fn();
    transport.onClose(closed);
    const opening = openAcpSession({ transport, cwd: '/work', clientInfo: { name: 'cindy', version: 'test' } })
      .catch(error => error);
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(3_249);
    expect(fake.controls).toEqual([{ type: 'stdin-end' }]);
    expect(closed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'protocol-error' }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await opening).toMatchObject({ info: { reason: 'protocol-error' } });
    expect(fake.kills).toEqual([undefined, 'SIGKILL']);
    expect(fake.controls).toHaveLength(1);
    fake.exit(null);
    expect(closed).toHaveBeenCalledOnce();
  });

  it('confirms a startup process that exits only after the close deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fake = fakeProcess({ exitOnKill: 'never' });
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = vi.fn();
    transport.onClose(closed);
    const agent = new AcpAgent({
      auth: {
        getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {}, getAuthEnv: async () => ({}),
      },
      runtimeConfig: {}, binaryPath: '', logger,
      clientInfo: { name: 'cindy', version: 'test' },
      endpoints: { connect: async () => transport },
    });
    const opening = agent.startSession({ workingDir: '/work', model: '', providerId: 'acp-plugin:fixture:agent' })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(10 * 60 * 1_000);
    const failure = await opening;
    expect(failure).toBeInstanceOf(AgentStartupCleanupPendingError);
    expect(fake.kills).toEqual([undefined, 'SIGKILL']);
    const stopped = vi.fn();
    void (failure as AgentStartupCleanupPendingError).whenStopped.then(stopped);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1_000);
    expect(stopped).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    fake.exit(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  });

  it.each([false, true])('ends a pending prompt before the long timeout (stop requested: %s)', async stop => {
    vi.useFakeTimers();
    const endpoint = await openEndpoint();
    await endpoint.session.send({ type: 'user', content: 'go' });
    await vi.advanceTimersByTimeAsync(0);
    expect(endpoint.prompts).toHaveLength(1);
    endpoint.stdout.emit('end');
    if (stop) await endpoint.session.abort();
    await vi.advanceTimersByTimeAsync(250);
    expect(endpoint.events.filter(event => event.type === 'error')).toMatchObject([
      { data: { isTerminal: true, reason: 'acp-agent-exited' } },
    ]);
    expect(endpoint.prompts).toHaveLength(1);
    expect(endpoint.controls).toEqual([{ type: 'stdin-end' }]);
    endpoint.exit(null);
    await endpoint.ended;
  });

  it('does not dispatch the next message to an idle disconnected session', async () => {
    vi.useFakeTimers();
    const endpoint = await openEndpoint();
    endpoint.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(250);
    await expect(endpoint.session.send({ type: 'user', content: 'next' })).rejects.toThrow('closed');
    expect(endpoint.prompts).toEqual([]);
    endpoint.exit(0);
    await endpoint.ended;
  });

  it('waits for real exit and escalates cleanup just once after reporting a broken pipe', async () => {
    vi.useFakeTimers();
    const fake = fakeProcess({ exitOnKill: 'SIGKILL' });
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = vi.fn();
    const line = vi.fn();
    transport.onClose(closed);
    transport.onLine(line);
    fake.stdout.emit('data', '{"last":true}');
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(249);
    expect(closed).not.toHaveBeenCalled();
    expect(fake.controls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(line).toHaveBeenCalledWith('{"last":true}');
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'protocol-error' }));
    expect(() => transport.write('{}')).toThrow('not running');
    expect(fake.controls).toEqual([{ type: 'stdin-end' }]);
    const done = vi.fn();
    const closing = transport.close().then(done);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(done).not.toHaveBeenCalled();
    expect(fake.kills).toEqual([undefined]);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(fake.kills).toEqual([undefined, 'SIGKILL']);
    expect(fake.controls).toHaveLength(1);
    expect(closed).toHaveBeenCalledOnce();
    expect(line).toHaveBeenCalledOnce();
  });

  it.each([0, 3])('keeps exit %i and the final diagnostic during the grace period', async code => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger, '_root__doubao-cindy-acp:doubao');
    const closed = vi.fn();
    transport.onClose(closed);
    fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(249);
    if (code) fake.stderr.emit('data', 'service_unavailable: 连接共享服务超时，请稍后重试\n');
    fake.exit(code);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(closed).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledWith({
      reason: 'peer-exited', detail: 'exit ' + code,
      ...(code ? { startupFailure: 'shared-service-timeout' } : {}),
    });
    expect(fake.controls).toEqual([]);
    expect(fake.kills).toEqual([]);
  });

  it.each([false, true])('lets a client close win over EOF (EOF first: %s)', async first => {
    vi.useFakeTimers();
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = vi.fn();
    transport.onClose(closed);
    if (first) fake.stdout.emit('end');
    const closing = transport.close();
    if (!first) fake.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(500);
    expect(closed).not.toHaveBeenCalled();
    fake.exit(0);
    await closing;
    expect(closed).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledWith({ reason: 'closed-by-client', detail: 'exit 0' });
    expect(fake.controls).toHaveLength(1);
  });

  it('does not interpret prolonged silence as EOF', async () => {
    vi.useFakeTimers();
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    const closed = vi.fn();
    transport.onClose(closed);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
    transport.write('{}');
    expect(fake.stdinWrites).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
    expect(fake.controls).toEqual([]);
    fake.exit(0);
  });

  it('isolates a replacement session from the late exit of the previous process', async () => {
    vi.useFakeTimers();
    const old = await openEndpoint();
    old.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(250);
    expect(old.controls).toHaveLength(1);
    const next = await openEndpoint();
    await next.session.send({ type: 'user', content: 'new turn' });
    await vi.advanceTimersByTimeAsync(0);
    old.exit(1);
    await old.ended;
    expect(old.prompts).toEqual([]);
    expect(next.prompts).toHaveLength(1);
    next.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: next.prompts[0], result: { stopReason: 'end_turn' } }) + '\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(next.events.some(event => event.type === 'error')).toBe(false);
    expect(next.events.some(event => event.type === 'done')).toBe(true);
    expect(next.controls).toEqual([]);
    next.exit(0);
    await next.ended;
  });
});

const controlFailures = [
  ['a coded error', Object.assign(new TypeError('open /tmp/fake-home/fake-key with sk-fake-123'), { code: 'EPIPE' }),
    { errorType: 'TypeError', errorCode: 'EPIPE' }],
  ['an error without a code', new Error('open /tmp/fake-home/fake-key with sk-fake-123'), { errorType: 'Error' }],
  ['a path as code and a key as name', Object.assign(new Error('sk-fake-123'), { name: 'sk-fake-123', code: '/tmp/fake-home/fake-key' }),
    { errorType: 'unknown' }],
  ['an overlong code', Object.assign(new Error('sk-fake-123'), { code: 'E'.repeat(65) }), { errorType: 'Error' }],
  ['a thrown string', '/tmp/fake-home/fake-key sk-fake-123', { errorType: 'unknown' }],
] as const;

describe('ACP control channel diagnostics', () => {
  it.each(controlFailures)('records only the kind of %s when stdin cannot be closed', async (_name, failure, kind) => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fake = fakeProcess();
    fake.proc.sendControl = () => { throw failure; };
    const done = vi.fn();
    const closing = createAcpProcessTransport(fake.proc, logger).close().then(done);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fake.kills).toEqual([]);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(fake.kills).toEqual([undefined]);
    expect(warn.mock.calls).toEqual([['acp endpoint stdin could not be closed', kind]]);
  });

  it.each(controlFailures)('records only the kind of %s when a control write fails after stdout ended', async (_name, failure, kind) => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fake = fakeProcess();
    const transport = createAcpProcessTransport(fake.proc, logger);
    fake.stdout.emit('end');
    vi.spyOn(fake.proc.stdin, 'write').mockImplementation(() => { throw failure; });
    expect(() => transport.write('{"method":"session/cancel","params":{"key":"sk-fake-123"}}')).not.toThrow();
    expect(warn.mock.calls).toEqual([['acp endpoint control write failed after stdout ended', kind]]);
  });

  it('records nothing when output ends and the control channel works', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fake = fakeProcess({ exitOnStdinEnd: true });
    const transport = createAcpProcessTransport(fake.proc, logger);
    fake.stdout.emit('end');
    transport.write('{"method":"session/cancel"}');
    await vi.advanceTimersByTimeAsync(250);
    expect(fake.controls).toEqual([{ type: 'stdin-end' }]);
    expect(warn).not.toHaveBeenCalled();
  });
});
