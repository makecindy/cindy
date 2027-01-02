import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import {
  createRemotePiFileOps,
  createSshPiTransport,
  killRemotePiManagerSession,
  shellQuote,
} from '../pi-remote-transport.js';
import type { PiTransportCloseInfo } from '@cindy/maker-core';

const { mockPiManagerKill } = vi.hoisted(() => ({
  mockPiManagerKill: vi.fn(),
}));

vi.mock('../pi-manager-client.js', () => ({
  piManagerKill: mockPiManagerKill,
  piManagerEnsure: vi.fn(),
  piManagerList: vi.fn(),
  ensurePiManagerInstalled: vi.fn(),
  resolvePiManagerBundlePath: vi.fn(),
  withPiManagerRpc: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('pi remote transport shellQuote', () => {
  it('round-trips a plain POSIX path', () => {
    const p = '/Users/yan/.xdt-server/v1/pi/pi';
    expect(shellQuote(p)).toBe(`'${p}'`);
  });

  it('escapes embedded single quotes (attacker-controlled path)', () => {
    const evil = "/tmp/foo'; touch /tmp/pwned; echo '";
    const quoted = shellQuote(evil);
    expect(quoted).not.toMatch(/(^|[^']); touch/);
    expect(quoted).toMatch(/'\''/);
  });

  it('round-trips a path with spaces and $ signs', () => {
    const p = '/tmp/my dir/$HOME/x';
    expect(shellQuote(p)).toBe(`'/tmp/my dir/\$HOME/x'`);
  });
});

describe('pi remote file ops command hygiene', () => {
  interface ExecResult {
    exitCode: number;
    stdout: string;
    stderr: string;
  }
  function fakeHost(stdout = 'FILE\n'): { calls: Array<{ cmd: string; input?: string }>; host: RemoteHost } {
    const calls: Array<{ cmd: string; input?: string }> = [];
    const host = {
      id: 'test-host',
      exec: async (cmd: string, opts?: { input?: string }) => {
        calls.push({ cmd, input: opts?.input });
        return { exitCode: 0, stdout, stderr: '' } satisfies ExecResult;
      },
    } as unknown as RemoteHost;
    return { calls, host };
  }

  function makeHostExec(stdout = '', exitCode = 0, stderr = ''): { calls: Array<{ cmd: string }>; host: RemoteHost } {
    const calls: Array<{ cmd: string }> = [];
    const host = {
      id: 'test-host',
      exec: async (cmd: string) => {
        calls.push({ cmd });
        return { exitCode, stdout, stderr } satisfies ExecResult;
      },
    } as unknown as RemoteHost;
    return { calls, host };
  }

  it('mkdirp uses shellQuote and never raw-interpolates the path', async () => {
    const { calls, host } = fakeHost();
    const ops = createRemotePiFileOps(host);
    const path = "/tmp/pi home; rm -rf /";
    await ops.mkdirp(path);
    const cmd = calls[0].cmd;
    expect(cmd).toContain('mkdir -p');
    const quotedPath = shellQuote(path);
    expect(cmd).toContain(quotedPath);
    const remainder = cmd.split(quotedPath).join('');
    expect(remainder).not.toContain('; rm -rf /');
    expect(cmd).toMatch(/\\''/);
  });

  it('writeFile passes content via stdin, never on the command line', async () => {
    const { calls, host } = fakeHost();
    const ops = createRemotePiFileOps(host);
    const content = 'SECRET_VALUE_123';
    await ops.writeFile('/tmp/pi-agent-home/models.json', content);
    expect(calls[0].input).toBe(content);
    expect(calls[0].cmd).not.toContain(content);
    expect(calls[0].cmd).toContain('cat >');
  });

  it('writeFile uses (umask 077 && cat >) for 0600-from-birth, optional chmod, and propagates failure', async () => {
    const host1 = makeHostExec();
    const ops1 = createRemotePiFileOps(host1.host);
    await ops1.writeFile('/tmp/x.json', 'content');
    expect(host1.calls[0].cmd).toContain('(umask 077 && cat > "$REMOTE_PATH")');
    expect(host1.calls[0].cmd).not.toMatch(/cat > "\$REMOTE_PATH"\)?\s*\n\s*chmod/);
    expect(host1.calls[0].cmd).not.toContain('chmod');

    const host2 = makeHostExec();
    const ops2 = createRemotePiFileOps(host2.host);
    await ops2.writeFile('/tmp/y.json', 'c', 0o600);
    expect(host2.calls[0].cmd).toContain('chmod 600');

    const host3 = makeHostExec('', 1, 'boom');
    const ops3 = createRemotePiFileOps(host3.host);
    await expect(ops3.writeFile('/tmp/z.json', 'c')).rejects.toThrow(/remote write failed \(exit 1\)/);
  });

  it('stat classifies MISSING as null', async () => {
    const { host } = fakeHost('MISSING\n');
    const ops = createRemotePiFileOps(host);
    expect(await ops.stat('/nope')).toBeNull();
  });

  it.each(['EACCES', 'EPERM', 'EIO'])('stat rejects %s instead of reporting a missing file', async (code) => {
    const { host } = makeHostExec('MISSING\n', 1, code);
    await expect(createRemotePiFileOps(host).stat('/private/AGENTS.md'))
      .rejects.toThrow(`remote stat failed (exit 1): ${code}`);
  });

  it('stat keeps arbitrary remote stderr and private filenames out of errors', async () => {
    const { host } = makeHostExec('', 1, 'EPRIVATE');
    await expect(createRemotePiFileOps(host).stat('/private/report.md'))
      .rejects.toThrow(/^remote stat failed \(exit 1\) while checking a remote path$/);
  });

  it('stat rejects malformed successful responses without exposing command output', async () => {
    const { host } = fakeHost('unexpected remote output');
    await expect(createRemotePiFileOps(host).stat('/private/AGENTS.md'))
      .rejects.toThrow('remote stat returned an invalid response');
  });

  it('lstat classifies symlinks without following them', async () => {
    const { calls, host } = fakeHost('SYMLINK\n');
    const ops = createRemotePiFileOps(host);

    await expect(ops.lstat!('/link')).resolves.toEqual({ isSymbolicLink: true });
    expect(calls[0].cmd).not.toContain('stat -L');
    expect(calls[0].cmd).toContain('%F');
    expect(calls[0].cmd).toContain('-- "$P"');
  });

  it('lstat classifies real entries and missing paths', async () => {
    const real = fakeHost('OTHER\n');
    await expect(createRemotePiFileOps(real.host).lstat!('/dir'))
      .resolves.toEqual({ isSymbolicLink: false });

    const missing = fakeHost('MISSING\n');
    await expect(createRemotePiFileOps(missing.host).lstat!('/gone')).resolves.toBeNull();
  });

  it('lstat rejects malformed successful responses', async () => {
    const { host } = fakeHost('unexpected remote output');
    await expect(createRemotePiFileOps(host).lstat!('/x'))
      .rejects.toThrow('remote lstat returned an invalid response');
  });

  it('hashes the complete remote file in place without transferring its contents', async () => {
    const digest = 'a'.repeat(64);
    const { calls, host } = makeHostExec(`${digest}\n`);
    const ops = createRemotePiFileOps(host);

    await expect(ops.sha256File('/srv/bot/SKILL.md')).resolves.toBe(digest);
    expect(calls[0].cmd).toContain('sha256sum');
    expect(calls[0].cmd).toContain('shasum -a 256');
    expect(calls[0].cmd).toContain('openssl dgst -sha256');
    expect(calls[0].cmd).not.toContain('head -c');
  });

  it('rm rejects on non-zero exitCode even when stderr is empty and preserves stderr details when present', async () => {
    const okHost = makeHostExec('', 0, '');
    await createRemotePiFileOps(okHost.host).rm('/tmp/perm-a.json');
    expect(okHost.calls[0].cmd).toContain('rm -f');

    const recursiveHost = makeHostExec('', 0, '');
    await createRemotePiFileOps(recursiveHost.host).rm('/tmp/dir-a', { recursive: true });
    expect(recursiveHost.calls[0].cmd).toContain('rm -rf');

    const emptyStderrHost = makeHostExec('', 1, '');
    await expect(createRemotePiFileOps(emptyStderrHost.host).rm('/tmp/perm-b.json'))
      .rejects.toThrow(/^remote rm failed \(exit 1\)$/);

    const blankStderrHost = makeHostExec('', 2, '   \n');
    await expect(createRemotePiFileOps(blankStderrHost.host).rm('/tmp/perm-c.json'))
      .rejects.toThrow(/^remote rm failed \(exit 2\)$/);

    const stderrHost = makeHostExec('', 1, 'Permission denied\n');
    await expect(createRemotePiFileOps(stderrHost.host).rm('/tmp/perm-d.json'))
      .rejects.toThrow('remote rm failed (exit 1): Permission denied');
  });

  it('writeFileAtomic and rmFileIfWriterMatches perform single-exec POSIX locked CAS and surface errors', async () => {
    const appliedHost = fakeHost('APPLIED\n');
    await expect(createRemotePiFileOps(appliedHost.host).writeFileAtomic!(
      '/tmp/perm-cas.json',
      '{"mode":"ask","_writer":"w1:2"}\n',
      { expectedWriter: 'w1:1' },
    )).resolves.toBe(true);
    expect(appliedHost.calls).toHaveLength(1);
    expect(appliedHost.calls[0].cmd).toContain('LOCK="${P}.lock.guard"');
    expect(appliedHost.calls[0].cmd).toContain('mv -f "$TMP" "$P"');
    expect(appliedHost.calls[0].cmd).toContain("EXPECTED='\\''w1:1'\\''");
    expect(appliedHost.calls[0].input).toBe('{"mode":"ask","_writer":"w1:2"}\n');

    const skippedWriteHost = makeHostExec('SKIPPED\n', 0, '');
    await expect(createRemotePiFileOps(skippedWriteHost.host).writeFileAtomic!(
      '/tmp/perm-cas.json',
      '{"mode":"ask","_writer":"w1:2"}\n',
      { expectedWriter: 'w1:1' },
    )).resolves.toBe(false);

    const badWriteStdoutHost = makeHostExec('UNEXPECTED\n', 0, '');
    await expect(createRemotePiFileOps(badWriteStdoutHost.host).writeFileAtomic!(
      '/tmp/perm-cas.json',
      '{"mode":"ask","_writer":"w1:2"}\n',
    )).rejects.toThrow('remote atomic write returned an invalid response');

    const failedWriteHost = makeHostExec('', 1, '');
    await expect(createRemotePiFileOps(failedWriteHost.host).writeFileAtomic!(
      '/tmp/perm-cas.json',
      '{"mode":"ask","_writer":"w1:2"}\n',
    )).rejects.toThrow(/^remote write failed \(exit 1\)$/);

    const invalidWriterHost = makeHostExec('APPLIED\n', 0, '');
    await expect(createRemotePiFileOps(invalidWriterHost.host).writeFileAtomic!(
      '/tmp/perm-cas.json',
      '{}\n',
      { expectedWriter: 'bad"writer' },
    )).rejects.toThrow('remote atomic write rejected invalid expectedWriter');
    expect(invalidWriterHost.calls).toHaveLength(0);

    const removedHost = makeHostExec('REMOVED\n', 0, '');
    await expect(createRemotePiFileOps(removedHost.host).rmFileIfWriterMatches!(
      '/tmp/perm-cas.json',
      'w1:1',
    )).resolves.toBe(true);
    expect(removedHost.calls).toHaveLength(1);
    expect(removedHost.calls[0].cmd).toContain('LOCK="${P}.lock.guard"');
    expect(removedHost.calls[0].cmd).toContain('rm -f "$P"');

    const skippedRmHost = makeHostExec('SKIPPED\n', 0, '');
    await expect(createRemotePiFileOps(skippedRmHost.host).rmFileIfWriterMatches!(
      '/tmp/perm-cas.json',
      'w1:1',
    )).resolves.toBe(false);

    const failedRmHost = makeHostExec('', 1, '');
    await expect(createRemotePiFileOps(failedRmHost.host).rmFileIfWriterMatches!(
      '/tmp/perm-cas.json',
      'w1:1',
    )).rejects.toThrow(/^remote rm failed \(exit 1\)$/);

    await expect(createRemotePiFileOps(invalidWriterHost.host).rmFileIfWriterMatches!(
      '/tmp/perm-cas.json',
      'bad writer',
    )).rejects.toThrow('remote conditional rm rejected invalid expectedWriter');
    expect(invalidWriterHost.calls).toHaveLength(0);
  });
});

describe('killRemotePiManagerSession — pi-manager exclusive path (post python retirement)', () => {
  it('delegates to piManagerKill with correct host and sessionId', async () => {
    mockPiManagerKill.mockResolvedValue(undefined);
    const host = { id: 'test-host-42' } as unknown as RemoteHost;

    await killRemotePiManagerSession(host, 'abc123-xyz_456');

    expect(mockPiManagerKill).toHaveBeenCalledTimes(1);
    expect(mockPiManagerKill).toHaveBeenCalledWith(
      host,
      expect.anything(),
      'abc123-xyz_456',
    );
  });

  it('propagates piManagerKill rejection (no silent swallow)', async () => {
    mockPiManagerKill.mockRejectedValue(new Error('daemon not running'));
    const host = { id: 'test-host' } as unknown as RemoteHost;

    await expect(
      killRemotePiManagerSession(host, 'valid-session'),
    ).rejects.toThrow('daemon not running');
  });

  it('rejects before calling piManagerKill when sessionId is invalid', async () => {
    mockPiManagerKill.mockResolvedValue(undefined);
    const host = { id: 'test' } as unknown as RemoteHost;

    await expect(
      killRemotePiManagerSession(host, 'BAD/../PATH'),
    ).rejects.toThrow(/unsafe sessionId/);

    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });

  it('accepts a valid sessionId and passes through to piManagerKill', async () => {
    mockPiManagerKill.mockResolvedValue(undefined);
    const host = { id: 'test' } as unknown as RemoteHost;

    await killRemotePiManagerSession(host, 'abc123-xyz_456');

    expect(mockPiManagerKill).toHaveBeenCalledWith(
      host,
      expect.anything(),
      'abc123-xyz_456',
    );
  });

  it('passes an explicit logger through to piManagerKill when provided', async () => {
    mockPiManagerKill.mockResolvedValue(undefined);
    const host = { id: 'test' } as unknown as RemoteHost;
    const customLogger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => customLogger,
    };

    await killRemotePiManagerSession(host, 'session-x', customLogger);

    expect(mockPiManagerKill).toHaveBeenCalledWith(
      host,
      customLogger,
      'session-x',
    );
  });
});

describe('killRemotePiManagerSession sessionId validation (sync rejection)', () => {
  it('rejects an empty sessionId (sync, no piManagerKill call)', async () => {
    const host = { id: 'test' } as unknown as RemoteHost;
    await expect(killRemotePiManagerSession(host, '')).rejects.toThrow(
      /unsafe sessionId/,
    );
    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });

  it('rejects a sessionId with path traversal (../)', async () => {
    const host = { id: 'test' } as unknown as RemoteHost;
    await expect(
      killRemotePiManagerSession(host, 'abc/../etc'),
    ).rejects.toThrow(/unsafe sessionId/);
    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });

  it('rejects a sessionId with spaces', async () => {
    const host = { id: 'test' } as unknown as RemoteHost;
    await expect(
      killRemotePiManagerSession(host, 'abc def'),
    ).rejects.toThrow(/unsafe sessionId/);
    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });

  it('rejects a sessionId with shell metacharacters ($)', async () => {
    const host = { id: 'test' } as unknown as RemoteHost;
    await expect(
      killRemotePiManagerSession(host, 'abc$(whoami)'),
    ).rejects.toThrow(/unsafe sessionId/);
    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });

  it('rejects a sessionId with shell metacharacters (backtick)', async () => {
    const host = { id: 'test' } as unknown as RemoteHost;
    await expect(
      killRemotePiManagerSession(host, 'abc`id`'),
    ).rejects.toThrow(/unsafe sessionId/);
    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });
});

function fakeLogger() {
  const logger = {
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    child: () => logger,
  };
  return logger;
}

describe('SSH stdout buffer overflow guard', () => {
  function fakeChannel() {
    const handlers: {
      onStderr?: (s: string) => void;
      onClose?: (info: { code: number | null; signal: string | null }) => void;
      onError?: (err: unknown) => void;
      onStdoutBytes?: (chunk: Buffer) => void;
    } = {};
    const handle = {
      write: vi.fn((_s: string) => true),
      kill: vi.fn(),
      onStderr: vi.fn((cb: (s: string) => void) => { handlers.onStderr = cb; }),
      onClose: vi.fn((cb: (info: { code: number | null; signal: string | null }) => void) => { handlers.onClose = cb; }),
      onError: vi.fn((cb: (err: unknown) => void) => { handlers.onError = cb; }),
      onStdoutBytes: vi.fn((cb: (chunk: Buffer) => void) => { handlers.onStdoutBytes = cb; }),
    };
    return { handlers, handle };
  }

  it.each(['close', 'error'] as const)('redacts complete stderr lines and flushes the final tail before %s', async (end) => {
    const { handlers, handle } = fakeChannel();
    const logger = fakeLogger();
    const transport = createSshPiTransport({
      remoteHost: { id: 'test-host', execStream: vi.fn().mockResolvedValue(handle) } as unknown as RemoteHost,
      binaryPath: '/remote/pi', args: ['--mode', 'rpc'], cwd: '/remote/workdir', env: {}, logger,
    });
    const lines: string[] = [];
    transport.onStderr!((line) => lines.push(line));
    const atClose: string[][] = [];
    transport.onClose(() => atClose.push([...lines]));
    await vi.waitFor(() => expect(handlers.onStderr).toBeDefined());
    handlers.onStderr!('sessionTo');
    handlers.onStderr!('ken=FAKE_OPAQUE_CREDENTIAL\r');
    expect(lines).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    handlers.onStderr!('\npassword="fake spaced');
    handlers.onStderr!(' password"\nError: Failed to load extension placeholder');
    if (end === 'close') handlers.onClose!({ code: 1, signal: null });
    else handlers.onError!(new Error('channel failed'));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('[REDACTED]');
    expect(lines[1]).toContain('[REDACTED]');
    expect(lines[2]).toBe('Error: Failed to load extension placeholder');
    expect(atClose).toEqual([lines]);
    const output = JSON.stringify({ lines, logs: logger.warn.mock.calls });
    expect(output).not.toContain('FAKE_OPAQUE_CREDENTIAL');
    expect(output).not.toContain('fake spaced');
    expect(output).not.toContain(' password');
    handlers.onStderr!('late secret');
    expect(lines).toHaveLength(3);
  });

  it('discards an entire oversized stderr line including its later chunks, then resumes', async () => {
    const { handlers, handle } = fakeChannel();
    const logger = fakeLogger();
    const transport = createSshPiTransport({
      remoteHost: { id: 'test-host', execStream: vi.fn().mockResolvedValue(handle) } as unknown as RemoteHost,
      binaryPath: '/remote/pi', args: ['--mode', 'rpc'], cwd: '/remote/workdir', env: {}, logger,
    });
    const lines: string[] = [];
    transport.onStderr!((line) => lines.push(line));
    await vi.waitFor(() => expect(handlers.onStderr).toBeDefined());
    handlers.onStderr!('sessionToken=' + 'x'.repeat(16 * 1024));
    handlers.onStderr!('FAKE_SECRET_TAIL');
    expect(lines).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(handle.kill).not.toHaveBeenCalled();
    handlers.onStderr!('\nError: missing extension\n');
    handlers.onStderr!('password=' + 'x'.repeat(16 * 1024) + 'FAKE_FINAL_TAIL');
    handlers.onClose!({ code: 1, signal: null });
    expect(lines).toEqual(['Error: missing extension']);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('FAKE');
  });

  it('resyncs after an oversized unterminated line instead of closing the transport', async () => {
    const execStream = vi.fn();
    const host = { id: 'test-host', execStream } as unknown as RemoteHost;
    const { handlers, handle } = fakeChannel();
    execStream.mockResolvedValue(handle);

    const transport = createSshPiTransport({
      remoteHost: host,
      binaryPath: '/remote/pi',
      args: ['--mode', 'rpc'],
      cwd: '/remote/workdir',
      env: {},
      logger: fakeLogger() as never,
    });
    const lines: string[] = [];
    const oversized: unknown[] = [];
    transport.onLine((line) => lines.push(line));
    transport.onOversizedFrame?.(() => oversized.push(true));
    const closed: PiTransportCloseInfo[] = [];
    transport.onClose((info) => closed.push(info));

    await vi.waitFor(() => expect(handlers.onStdoutBytes).toBeDefined());

    handlers.onStdoutBytes!(Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
    handlers.onStdoutBytes!(Buffer.from('residual-base64-fragment\n{"ok":1}\n'));

    expect(closed).toHaveLength(0);
    expect(handle.kill).not.toHaveBeenCalled();
    expect(oversized).toHaveLength(1);
    expect(lines).toEqual(['{"ok":1}']);
    await expect(transport.writeLine('{"type":"request"}')).resolves.toBeUndefined();
  });

  it('frames lines spread over newline-free chunks and enforces the limit on their accumulated length', async () => {
    const execStream = vi.fn();
    const { handlers, handle } = fakeChannel();
    execStream.mockResolvedValue(handle);
    const transport = createSshPiTransport({
      remoteHost: { id: 'test-host', execStream } as unknown as RemoteHost,
      binaryPath: '/remote/pi', args: ['--mode', 'rpc'], cwd: '/remote/workdir', env: {},
      logger: fakeLogger() as never,
    });
    const lines: string[] = [];
    const oversized: unknown[] = [];
    transport.onLine((line) => lines.push(line));
    transport.onOversizedFrame?.(() => oversized.push(true));
    await vi.waitFor(() => expect(handlers.onStdoutBytes).toBeDefined());

    const frame = Buffer.from(`{"m":"${'你好'.repeat(3000)}"}\n`, 'utf8');
    for (let offset = 0; offset < frame.length; offset += 7) handlers.onStdoutBytes!(frame.subarray(offset, offset + 7));
    expect(lines).toEqual([`{"m":"${'你好'.repeat(3000)}"}`]);

    const block = Buffer.alloc(64 * 1024, 0x62);
    for (let i = 0; i < 257; i += 1) handlers.onStdoutBytes!(block);
    expect(oversized).toHaveLength(1);
    handlers.onStdoutBytes!(Buffer.concat([block, Buffer.from('\n{"ok":2}\n{"tail":')]));
    handlers.onStdoutBytes!(Buffer.from('3}'));
    handlers.onClose!({ code: 0, signal: null });
    expect(lines.slice(1)).toEqual(['{"ok":2}', '{"tail":3}']);
  });

  it('does not trip the guard on legitimately large line-framed output', async () => {
    const execStream = vi.fn();
    const host = { id: 'test-host', execStream } as unknown as RemoteHost;
    const { handlers, handle } = fakeChannel();
    execStream.mockResolvedValue(handle);

    const transport = createSshPiTransport({
      remoteHost: host,
      binaryPath: '/remote/pi',
      args: ['--mode', 'rpc'],
      cwd: '/remote/workdir',
      env: {},
      logger: fakeLogger() as never,
    });
    const lines: string[] = [];
    transport.onLine((line) => lines.push(line));
    const closed: PiTransportCloseInfo[] = [];
    transport.onClose((info) => closed.push(info));

    await vi.waitFor(() => expect(handlers.onStdoutBytes).toBeDefined());

    const chunk = Buffer.concat([Buffer.alloc(1024 * 1024, 0x61), Buffer.from('{"type":"event","method":"x"}\n')]);
    for (let i = 0; i < 20; i += 1) handlers.onStdoutBytes!(chunk);

    expect(closed).toHaveLength(0);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toContain('{"type":"event"');
  });
});

describe('SSH write queue overflow guard', () => {
  it('closes transport and rejects writes beyond the cap when channel never establishes', async () => {
    const execStream = vi.fn(() => new Promise(() => { }));
    const host = { id: 'test-host', execStream } as unknown as RemoteHost;

    const transport = createSshPiTransport({
      remoteHost: host,
      binaryPath: '/remote/pi',
      args: ['--mode', 'rpc'],
      cwd: '/remote/workdir',
      env: {},
      logger: fakeLogger() as never,
    });
    const closed: PiTransportCloseInfo[] = [];
    transport.onClose((info) => closed.push(info));

    const queued: Array<Promise<void>> = [];
    for (let i = 0; i < 256; i += 1) {
      queued.push(transport.writeLine(`{"type":"request","id":${i}}`));
    }
    await expect(transport.writeLine('{"type":"request","id":999}')).rejects.toThrow(/queue overflow/);
    expect(closed).toHaveLength(1);
    expect(closed[0].reason).toMatch(/queue overflow/);
    const settled = await Promise.allSettled(queued);
    for (const result of settled) {
      expect(result.status).toBe('rejected');
    }
    await expect(transport.writeLine('{"type":"request"}')).rejects.toThrow(/closed/);
  });
});

describe('SSH handshake timeout covers execStream phase', () => {
  it('fires close when execStream never resolves (channel null) and writes are queued', async () => {
    vi.useFakeTimers();
    try {
      const execStream = vi.fn(() => new Promise(() => { }));
      const host = { id: 'test-host', execStream } as unknown as RemoteHost;

      const transport = createSshPiTransport({
        remoteHost: host,
        binaryPath: '/remote/pi',
        args: ['--mode', 'rpc'],
        cwd: '/remote/workdir',
        env: {},
        logger: fakeLogger() as never,
      });
      const closed: PiTransportCloseInfo[] = [];
      transport.onClose((info) => closed.push(info));

      const pendingWrite = transport.writeLine('{"type":"request","id":1}');
      vi.advanceTimersByTime(15_000);
      await expect(pendingWrite).rejects.toThrow(/closed|timeout/);

      expect(closed).toHaveLength(1);
      expect(closed[0].reason).toMatch(/handshake timeout/);
      await expect(transport.writeLine('{"type":"request","id":2}')).rejects.toThrow(/closed/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fire close for idle transport (no queued writes) even if execStream hangs', async () => {
    vi.useFakeTimers();
    try {
      const execStream = vi.fn(() => new Promise(() => { }));
      const host = { id: 'test-host', execStream } as unknown as RemoteHost;

      const transport = createSshPiTransport({
        remoteHost: host,
        binaryPath: '/remote/pi',
        args: ['--mode', 'rpc'],
        cwd: '/remote/workdir',
        env: {},
        logger: fakeLogger() as never,
      });
      const closed: PiTransportCloseInfo[] = [];
      transport.onClose((info) => closed.push(info));

      vi.advanceTimersByTime(60_000);
      await Promise.resolve();

      expect(closed).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SSH write backpressure and drain handling', () => {
  function makeBackpressureChannel(writeImpl: (data: string) => boolean) {
    const drainListeners = new Set<() => void>();
    const handlers: {
      onClose?: (info: { code: number | null; signal: string | null }) => void;
      onError?: (err: unknown) => void;
      onStderr?: (s: string) => void;
      onStdoutBytes?: (chunk: Buffer) => void;
    } = {};
    const payloadWrites: string[] = [];
    const handle = {
      write: vi.fn((data: string) => {
        if (data === '\n\n') return true;
        payloadWrites.push(data);
        return writeImpl(data);
      }),
      kill: vi.fn(),
      onDrain: vi.fn((cb: () => void) => {
        drainListeners.add(cb);
        return () => {
          drainListeners.delete(cb);
        };
      }),
      onStderr: vi.fn((cb: (s: string) => void) => {
        handlers.onStderr = cb;
        return () => {};
      }),
      onClose: vi.fn((cb: (info: { code: number | null; signal: string | null }) => void) => {
        handlers.onClose = cb;
        return () => {};
      }),
      onError: vi.fn((cb: (err: unknown) => void) => {
        handlers.onError = cb;
        return () => {};
      }),
      onStdoutBytes: vi.fn((cb: (chunk: Buffer) => void) => {
        handlers.onStdoutBytes = cb;
        return () => {};
      }),
    };
    const emitDrain = (maxInvocations = 10): number => {
      let count = 0;
      for (const cb of [...drainListeners]) {
        count += 1;
        if (count > maxInvocations) break;
        cb();
      }
      return count;
    };
    const emitDrainUnsafeSet = (maxInvocations = 10): number => {
      let count = 0;
      for (const cb of drainListeners) {
        count += 1;
        if (count > maxInvocations) break;
        cb();
      }
      return count;
    };
    return { drainListeners, emitDrain, emitDrainUnsafeSet, handlers, handle, payloadWrites };
  }

  it('writes a backpressured large line once, cleans up onDrain, and does not re-enter on drain', async () => {
    const { drainListeners, emitDrainUnsafeSet, handlers, handle, payloadWrites } = makeBackpressureChannel(() => false);
    const transport = createSshPiTransport({
      remoteHost: { id: 'test-host', execStream: vi.fn().mockResolvedValue(handle) } as unknown as RemoteHost,
      binaryPath: '/remote/pi',
      args: ['--mode', 'rpc'],
      cwd: '/remote/workdir',
      env: {},
      logger: fakeLogger() as never,
    });
    await vi.waitFor(() => expect(handlers.onStdoutBytes).toBeDefined());

    const largeLine = JSON.stringify({ type: 'prompt', payload: 'x'.repeat(64) });
    let settled = false;
    const writePromise = transport.writeLine(largeLine).then(() => {
      settled = true;
    });

    expect(payloadWrites).toEqual([`${largeLine}\n`]);
    expect(drainListeners.size).toBe(1);
    await Promise.resolve();
    expect(settled).toBe(false);

    const invocations = emitDrainUnsafeSet();
    await expect(writePromise).resolves.toBeUndefined();
    expect(invocations).toBe(1);
    expect(payloadWrites).toEqual([`${largeLine}\n`]);
    expect(drainListeners.size).toBe(0);
    expect(emitDrainUnsafeSet()).toBe(0);
    expect(payloadWrites).toHaveLength(1);
  });

  it('queues subsequent writes while waiting for drain and flushes each line once in FIFO order', async () => {
    const writeResults = [false, false, true];
    const { drainListeners, emitDrain, handlers, handle, payloadWrites } = makeBackpressureChannel(
      () => writeResults.shift() ?? true,
    );
    const transport = createSshPiTransport({
      remoteHost: { id: 'test-host', execStream: vi.fn().mockResolvedValue(handle) } as unknown as RemoteHost,
      binaryPath: '/remote/pi',
      args: ['--mode', 'rpc'],
      cwd: '/remote/workdir',
      env: {},
      logger: fakeLogger() as never,
    });
    await vi.waitFor(() => expect(handlers.onStdoutBytes).toBeDefined());

    const order: number[] = [];
    const p1 = transport.writeLine('{"id":1}').then(() => order.push(1));
    const p2 = transport.writeLine('{"id":2}').then(() => order.push(2));
    const p3 = transport.writeLine('{"id":3}').then(() => order.push(3));

    expect(payloadWrites).toEqual(['{"id":1}\n']);
    expect(drainListeners.size).toBe(1);

    const firstRound = emitDrain();
    await p1;
    expect(firstRound).toBe(1);
    expect(payloadWrites).toEqual(['{"id":1}\n', '{"id":2}\n']);
    expect(drainListeners.size).toBe(1);
    expect(order).toEqual([1]);

    const secondRound = emitDrain();
    await Promise.all([p2, p3]);
    expect(secondRound).toBe(1);
    expect(payloadWrites).toEqual(['{"id":1}\n', '{"id":2}\n', '{"id":3}\n']);
    expect(drainListeners.size).toBe(0);
    expect(order).toEqual([1, 2, 3]);
  });

  it('unsubscribes onDrain, clears timers, and rejects draining and queued writes on channel close', async () => {
    vi.useFakeTimers();
    try {
      const { drainListeners, handlers, handle } = makeBackpressureChannel(() => false);
      const transport = createSshPiTransport({
        remoteHost: { id: 'test-host', execStream: vi.fn().mockResolvedValue(handle) } as unknown as RemoteHost,
        binaryPath: '/remote/pi',
        args: ['--mode', 'rpc'],
        cwd: '/remote/workdir',
        env: {},
        logger: fakeLogger() as never,
      });
      const closed: PiTransportCloseInfo[] = [];
      transport.onClose((info) => closed.push(info));
      await vi.waitFor(() => expect(handlers.onClose).toBeDefined());

      const p1 = transport.writeLine('{"id":1}');
      const p2 = transport.writeLine('{"id":2}');
      expect(drainListeners.size).toBe(1);

      handlers.onClose!({ code: 1, signal: null });
      await expect(p1).rejects.toThrow(/pi ssh transport closed/);
      await expect(p2).rejects.toThrow(/pi ssh transport closed/);
      expect(drainListeners.size).toBe(0);
      expect(closed).toHaveLength(1);

      vi.advanceTimersByTime(35_000);
      expect(closed).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the transport, unsubscribes onDrain, and rejects writes when backpressure times out', async () => {
    vi.useFakeTimers();
    try {
      const { drainListeners, handlers, handle } = makeBackpressureChannel(() => false);
      const transport = createSshPiTransport({
        remoteHost: { id: 'test-host', execStream: vi.fn().mockResolvedValue(handle) } as unknown as RemoteHost,
        binaryPath: '/remote/pi',
        args: ['--mode', 'rpc'],
        cwd: '/remote/workdir',
        env: {},
        logger: fakeLogger() as never,
      });
      const closed: PiTransportCloseInfo[] = [];
      transport.onClose((info) => closed.push(info));
      await vi.waitFor(() => expect(handlers.onStdoutBytes).toBeDefined());
      handlers.onStdoutBytes!(Buffer.from('{"type":"ready"}\n'));

      const p1 = transport.writeLine('{"id":1}');
      const p2 = transport.writeLine('{"id":2}');
      expect(drainListeners.size).toBe(1);

      vi.advanceTimersByTime(29_999);
      expect(closed).toHaveLength(0);

      vi.advanceTimersByTime(1);
      await expect(p1).rejects.toThrow(/backpressure timeout/);
      await expect(p2).rejects.toThrow(/backpressure timeout/);
      expect(closed).toHaveLength(1);
      expect(closed[0].reason).toMatch(/backpressure timeout/);
      expect(drainListeners.size).toBe(0);
      expect(handle.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
