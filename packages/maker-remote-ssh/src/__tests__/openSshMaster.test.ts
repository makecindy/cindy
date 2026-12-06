import { EventEmitter } from 'node:events';
import { Duplex, PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenSshMaster } from '../OpenSshMaster.js';
import { RemoteHost } from '../RemoteHost.js';

const mocked = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn(), mkdtemp: vi.fn(), rm: vi.fn(), createConnection: vi.fn() }));
vi.mock('node:net', async importOriginal => ({
  ...await importOriginal<typeof import('node:net')>(),
  createConnection: mocked.createConnection,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: mocked.spawn,
  execFile: mocked.execFile,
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

function reply(text: string) {
  const process = fakeProcess();
  process.stdin.once('data', () => {
    queueMicrotask(() => process.stdout.end(Buffer.from('\x01' + text)));
  });
  process.stdout.once('end', () => process.emit('close', 0, null));
  return process;
}

function fakeControl() {
  const signals: string[] = [];
  let automatic = true;
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      signals.push(chunk.toString());
      if (automatic) queueMicrotask(() => socket.push(Buffer.from([1])));
      done();
    },
  });
  queueMicrotask(() => socket.push(Buffer.from([1])));
  return { socket, signals, hold: () => { automatic = false; }, acknowledge: () => socket.push(Buffer.from([1])) };
}

// Test value: RemoteHost.execStream and exec through the real OpenSshMaster.
// PR #14530 P2: local spawn previously cleared the setup deadline before remote readiness.
// Existing tests mock OpenSshMaster.exec, so they cannot catch its premature success.
// Minimal input: one child that stays running without sending the remote ready byte.
// Unit tier: fake process streams and timers, with no external SSH service or credentials.
describe('OpenSSH remote command readiness', () => {
  let host: RemoteHost;
  let child: ReturnType<typeof fakeProcess>;
  let masterProcess: ReturnType<typeof fakeProcess>;
  let master: OpenSshMaster;
  let controls: ReturnType<typeof fakeControl>[];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mocked.mkdtemp.mockResolvedValue('/tmp/cindy-ssh-unit');
    mocked.rm.mockResolvedValue(undefined);
    controls = [];
    mocked.createConnection.mockImplementation(() => {
      const control = fakeControl();
      controls.push(control);
      return control.socket;
    });
    child = fakeProcess();
    masterProcess = fakeProcess();
    mocked.execFile.mockImplementation((_file, _args, _options, callback) => {
      queueMicrotask(() => callback(null, '', ''));
      return fakeProcess();
    });
    mocked.spawn.mockImplementation((_file: string, args: string[]) => {
      if (args.includes('-M')) return masterProcess;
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
    const connect = vi.spyOn(OpenSshMaster, 'connect');
    await host.connect();
    master = await connect.mock.results[0].value;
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

  it('keeps the setup deadline until the reserved signal channel is ready', async () => {
    const control = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
    mocked.createConnection.mockReturnValueOnce(control);
    const input: Buffer[] = [];
    child.stdin.on('data', chunk => input.push(Buffer.from(chunk)));
    const pending = host.execStream('cat', { timeoutMs: 30_000 });
    const failure = expect(pending).rejects.toThrow('setup timed out');
    child.stdout.write(Buffer.from([1]));
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(child.kill).toHaveBeenCalled();
    expect(control.destroyed).toBe(true);
    expect(input.some(chunk => chunk.equals(Buffer.from([1])))).toBe(false);
  });

  it('cancels a signal forward that finishes after the setup deadline', async () => {
    let finishForward!: () => void;
    mocked.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
      finishForward = () => callback(null, '', '');
      return fakeProcess();
    });
    const pending = host.execStream('cat', { timeoutMs: 30_000 });
    const failure = expect(pending).rejects.toThrow('setup timed out');
    child.stdout.write(Buffer.from([1]));
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(mocked.createConnection).not.toHaveBeenCalled();
    finishForward();
    await vi.advanceTimersByTimeAsync(0);
    const requests: string[][] = mocked.execFile.mock.calls.map(call => call[1]);
    expect(requests.map(args => args.slice(args.indexOf('-O') + 1, args.indexOf('-O') + 3))).toEqual([
      ['forward', '-L'], ['cancel', '-L'],
    ]);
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

  it('sends the requested remote signal before closing the local command process', async () => {
    const pending = host.execStream('cat', { timeoutMs: 30_000 });
    child.stdout.write(Buffer.from([1]));
    const handle = await pending;
    const control = controls[0]!;
    control.hold();
    handle.kill('INT');
    await vi.advanceTimersByTimeAsync(0);
    expect(child.kill).not.toHaveBeenCalled();
    expect(control.signals).toEqual(['INT\n']);
    control.acknowledge();
    await vi.advanceTimersByTimeAsync(0);
    expect(child.kill).toHaveBeenCalled();
  });

  // The relay owns a separate transport at MaxSessions=1 (P2 r4803300081).
  // Cover every exit owner through the public handle, including unexpected
  // transport exit. On owner-close/owner-exit (P2 r4810213211), the remote
  // temp-dir cleanup must still execute before tearing down the relay transport.
  // Process fakes isolate lifecycle races in the unit tier; actual per-connection
  // session admission and directory removal are covered by the integration test.
  it.each(['forward-close', 'owner-close', 'relay-exit', 'owner-exit', 'cleanup-error'])('isolates control configuration and cleans up before releasing the relay transport on %s', async outcome => {
    const relay = fakeProcess();
    relay.stdin.once('data', () => {
      queueMicrotask(() => relay.stdout.write(Buffer.from('\x01' + '37431\n')));
    });
    const relayMaster = fakeProcess();
    const events: string[] = [];
    const cleanup = reply('');
    const originalKill = relayMaster.kill;
    relayMaster.kill = vi.fn((signal?: string) => {
      events.push('transport-close');
      return originalKill(signal);
    });
    const commands = [reply('/tmp/cindy-forward.abcdefgh\n'), relay, cleanup];
    mocked.mkdtemp.mockResolvedValueOnce('/tmp/cindy-ssh-relay-unit');
    if (outcome === 'cleanup-error') mocked.rm.mockImplementation(async (path: string) => {
      if (path === '/tmp/cindy-ssh-relay-unit') throw new Error('socket cleanup failed');
    });
    mocked.spawn.mockImplementation((_file: string, args: string[]) => {
      if (args.includes('-M')) return relayMaster;
      if (args.includes('-O')) {
        const check = fakeProcess();
        queueMicrotask(() => check.emit('exit', 0));
        return check;
      }
      const command = commands.shift();
      if (!command) throw new Error('Unexpected SSH command');
      if (command === cleanup) events.push('remote-cleanup');
      return command;
    });
    const forward = await master.openReverseForward({ localHost: '127.0.0.1', localPort: 37430, remotePort: 37431 });
    if (outcome === 'forward-close' || outcome === 'cleanup-error') await forward.close();
    else if (outcome === 'owner-close') await master.close();
    else if (outcome === 'relay-exit') relay.kill();
    else masterProcess.kill();
    await forward.closed;
    await forward.close();
    expect(commands).toHaveLength(0);
    expect(events).toEqual(['remote-cleanup', 'transport-close']);
    expect(relayMaster.kill).toHaveBeenCalledOnce();
    if (outcome === 'forward-close' || outcome === 'relay-exit' || outcome === 'cleanup-error') expect(host.getStatus()).toBe('ready');
    const requests: string[][] = mocked.execFile.mock.calls.map(call => call[1]).filter(args => args.includes('-R'));
    for (const action of ['forward', 'cancel']) {
      const args = requests.find(args => args.includes(action));
      expect(args?.slice(0, 2)).toEqual(['-F', '/dev/null']);
      expect(args?.filter(arg => arg === '-R')).toHaveLength(1);
      expect(args).toContain('/tmp/cindy-forward.abcdefgh/forward:127.0.0.1:37430');
    }
  });

  it('closes a relay transport that becomes ready after its owner starts closing', async () => {
    const relayMaster = fakeProcess();
    const check = fakeProcess();
    let markChecking = () => {};
    const checking = new Promise<void>(resolve => { markChecking = resolve; });
    mocked.spawn.mockImplementation((_file: string, args: string[]) => {
      if (args.includes('-M')) return relayMaster;
      if (args.includes('-O')) { markChecking(); return check; }
      throw new Error('A relay must not start after its owner closes');
    });
    const opening = master.openReverseForward({ localHost: '127.0.0.1', localPort: 37430, remotePort: 0 });
    const rejected = expect(opening).rejects.toThrow('connection is closing');
    await checking;
    const closed = master.close();
    check.emit('exit', 0);
    await Promise.all([closed, rejected]);
    expect(relayMaster.kill).toHaveBeenCalledOnce();
  });

  it('reclaims a relay transport after a bind rejection without disconnecting its owner', async () => {
    const relayMaster = fakeProcess();
    const commands = [reply('/tmp/cindy-forward.abcdefgh\n'), reply('')];
    mocked.spawn.mockImplementation((_file: string, args: string[]) => {
      if (args.includes('-M')) return relayMaster;
      if (args.includes('-O')) {
        const check = fakeProcess();
        queueMicrotask(() => check.emit('exit', 0));
        return check;
      }
      const command = commands.shift();
      if (!command) throw new Error('Unexpected relay command');
      return command;
    });
    mocked.execFile.mockImplementation((_file, args: string[], _options, callback) => {
      const error = args.includes('-R') && args.includes('forward') ? new Error('relay bind rejected') : null;
      queueMicrotask(() => callback(error, '', ''));
      return fakeProcess();
    });
    await expect(master.openReverseForward({ localHost: '127.0.0.1', localPort: 37430, remotePort: 0 }))
      .rejects.toThrow('relay bind rejected');
    expect(relayMaster.kill).toHaveBeenCalledOnce();
    expect(host.getStatus()).toBe('ready');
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

  // PR #14530 P2 r4810213208: read-only OpenSSH trust preflight must distinguish
  // trusted, alias-keyed, CA-trusted, revoked-only, missing and non-GSSAPI hosts
  // without opening any SSH connection. Unit tier fakes only execFile stdout.
  it.each([
    {
      name: 'known-port-22', port: 22, gssapi: 'yes', alias: undefined,
      keygenOut: '# Host server.example.test found: line 1\nserver.example.test ssh-ed25519 AAAA\n',
      expectedLookup: 'server.example.test', expected: true,
    },
    {
      name: 'known-custom-port', port: 2222, gssapi: 'yes', alias: undefined,
      keygenOut: '# Host [server.example.test]:2222 found: line 1\n[server.example.test]:2222 ssh-ed25519 AAAA\n',
      expectedLookup: '[server.example.test]:2222', expected: true,
    },
    {
      name: 'host-key-alias', port: 2222, gssapi: 'yes', alias: 'pinned.alias.test',
      keygenOut: '# Host pinned.alias.test found: line 1\npinned.alias.test ssh-ed25519 AAAA\n',
      expectedLookup: 'pinned.alias.test', expected: true,
    },
    {
      name: 'cert-authority', port: 22, gssapi: 'yes', alias: undefined,
      keygenOut: '# Host server.example.test found: line 1 CA\n@cert-authority *.example.test ssh-ed25519 AAAA\n',
      expectedLookup: 'server.example.test', expected: true,
    },
    {
      name: 'revoked-only', port: 22, gssapi: 'yes', alias: undefined,
      keygenOut: '# Host server.example.test found: line 1 REVOKED\n@revoked server.example.test ssh-ed25519 AAAA\n',
      expectedLookup: 'server.example.test', expected: false,
    },
    {
      name: 'missing', port: 22, gssapi: 'yes', alias: undefined,
      keygenOut: null, expectedLookup: 'server.example.test', expected: false,
    },
    {
      name: 'non-gssapi', port: 22, gssapi: 'no', alias: undefined,
      keygenOut: null, expectedLookup: null, expected: false,
    },
  ])('checks read-only OpenSSH known_hosts trust: $name', async ({ port, gssapi, alias, keygenOut, expectedLookup, expected }) => {
    const keygenCalls: string[][] = [];
    mocked.execFile.mockImplementation((file: string, args: string[], _options, callback) => {
      if (file === '/usr/bin/ssh') {
        const lines = [
          `gssapiauthentication ${gssapi}`,
          'hostname server.example.test',
          'user tester',
          `port ${port}`,
          'userknownhostsfile /tmp/known_hosts /tmp/known_hosts2',
          ...(alias ? [`hostkeyalias ${alias}`] : []),
        ];
        queueMicrotask(() => callback(null, { stdout: lines.join('\n') + '\n', stderr: '' }));
        return fakeProcess();
      }
      keygenCalls.push(args);
      if (keygenOut === null) queueMicrotask(() => callback(new Error('not found'), '', ''));
      else queueMicrotask(() => callback(null, { stdout: keygenOut, stderr: '' }));
      return fakeProcess();
    });
    const known = await OpenSshMaster.hasKnownHostKey({
      id: 'gssapi-fixture', hostname: 'server.example.test', user: 'tester', port,
    });
    expect(known).toBe(expected);
    if (expectedLookup === null) expect(keygenCalls).toHaveLength(0);
    else expect(keygenCalls[0]).toEqual(['-F', expectedLookup, '-f', '/tmp/known_hosts']);
  });
});
