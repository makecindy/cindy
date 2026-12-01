import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenSshMaster } from '../OpenSshMaster.js';
import { RemoteHost } from '../RemoteHost.js';

const mocked = vi.hoisted(() => ({ spawn: vi.fn(), mkdtemp: vi.fn(), rm: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: mocked.spawn,
}));
vi.mock('node:fs/promises', () => ({ mkdtemp: mocked.mkdtemp, rm: mocked.rm }));

function fakeProcess() {
  const process = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn((_signal?: string) => {
      process.signalCode = _signal ?? 'SIGTERM';
      queueMicrotask(() => process.emit('close', null, process.signalCode));
      return true;
    }),
  });
  return process;
}

// Test value: RemoteHost.execStream and exec through the real OpenSshMaster.
// PR #14530 P2: local spawn previously cleared the setup deadline before remote readiness.
// Existing tests mock OpenSshMaster.exec, so they cannot catch its premature success.
// Minimal input: one child that stays running without sending the remote ready byte.
// Unit tier: fake process streams and timers, with no external SSH service or credentials.
describe('OpenSSH remote command readiness', () => {
  let host: RemoteHost;
  let child: ReturnType<typeof fakeProcess>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mocked.mkdtemp.mockResolvedValue('/tmp/cindy-ssh-unit');
    mocked.rm.mockResolvedValue(undefined);
    child = fakeProcess();
    const master = fakeProcess();
    mocked.spawn.mockImplementation((_file: string, args: string[]) => {
      if (args.includes('-M')) return master;
      if (args.includes('-O')) {
        const check = fakeProcess();
        queueMicrotask(() => check.emit('exit', 0));
        return check;
      }
      return child;
    });
    vi.spyOn(OpenSshMaster, 'configSupportsGssapi').mockResolvedValue(true);
    host = new RemoteHost({
      id: 'gssapi-fixture', hostname: 'server.example.test', port: 22,
      user: 'tester', authMethod: 'agent', source: 'ssh-config', managedByCindy: false,
    }, {
      enableSystemOpenSsh: true,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await host.connect();
  });

  afterEach(async () => {
    await host.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('rejects an unconfirmed channel at the setup deadline and closes its process', async () => {
    const pending = host.execStream('cat', { timeoutMs: 30_000 });
    const failure = expect(pending).rejects.toThrow('setup timed out');
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(child.kill).toHaveBeenCalled();
    expect(host.getStatus()).toBe('ready');
  });

  it('preserves binary stdout following the ready byte in the same chunk', async () => {
    const pending = host.execStream('cat', { timeoutMs: 30_000 });
    const bytes = Buffer.from([0, 255, 195, 169, 10]);
    child.stdout.write(Buffer.concat([Buffer.from([1]), bytes]));
    const handle = await pending;
    const received = new Promise<Buffer>((resolve) => handle.onStdoutBytes(resolve));
    expect(await received).toEqual(bytes);
    handle.kill();
  });

  it('includes channel setup in the buffered command deadline', async () => {
    const pending = host.exec('cat', { timeoutMs: 30_000 });
    const failure = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(20_000);
    child.stdout.write(Buffer.from([1]));
    await vi.advanceTimersByTimeAsync(10_000);
    await failure;
    expect(child.kill).toHaveBeenCalled();
  });

  it('keeps a fast command output, stderr and exit status after readiness', async () => {
    const pending = host.exec('probe', { timeoutMs: 30_000 });
    child.stdout.end(Buffer.concat([Buffer.from([1]), Buffer.from('result')]));
    child.stderr.end(Buffer.from('diagnostic'));
    child.stdout.once('end', () => child.emit('close', 7, null));
    expect(await pending).toMatchObject({ stdout: 'result', stderr: 'diagnostic', exitCode: 7 });
  });

  it('lets an established silent command outlive the setup deadline', async () => {
    const pending = host.execStream('sleep 60', { timeoutMs: 30_000 });
    child.stdout.write(Buffer.from([1]));
    const handle = await pending;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(child.kill).not.toHaveBeenCalled();
    handle.kill();
  });

  it.each(['error', 'close', 'stdout-end', 'stdin-error', 'invalid-ready'])('rejects %s before remote readiness', async (failure) => {
    const pending = host.execStream('cat', { timeoutMs: 30_000 });
    const rejected = expect(pending).rejects.toThrow();
    if (failure === 'error') child.emit('error', new Error('spawn failed'));
    if (failure === 'close') child.emit('close', 255, null);
    if (failure === 'stdout-end') child.stdout.end();
    if (failure === 'stdin-error') child.stdin.emit('error', new Error('write failed'));
    if (failure === 'invalid-ready') child.stdout.write(Buffer.from('unexpected output'));
    await rejected;
    expect(child.kill).toHaveBeenCalled();
  });
});
