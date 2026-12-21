import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenSshClient, openSshCommand } from '../OpenSshClient.js';
import { RemoteHost } from '../RemoteHost.js';
import type { HostConfig } from '../types.js';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), readFile: vi.fn(), rm: vi.fn(), mkdtemp: vi.fn(), chmod: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('node:fs', () => ({ promises: { readFile: mocks.readFile, rm: mocks.rm, mkdtemp: mocks.mkdtemp, chmod: mocks.chmod } }));

class FakeProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => { queueMicrotask(() => this.emit('close', null, 'SIGTERM')); return true; });
}

const config: HostConfig = { id: 'dev', hostname: 'host.example', port: 22, user: 'user',
  authMethod: 'openssh', source: 'manual', managedByCindy: false };
const key = Buffer.from('fixture-host-public-key');
const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
const logger = { debug() {}, info() {}, warn() {}, error() {} };
let children: FakeProcess[];

function authenticate(child: FakeProcess, fp = fingerprint): void {
  child.stderr.write(`debug1: Connection established.\ndebug1: Server host key: ssh-ed25519 ${fp}\n`);
  child.stderr.write('debug1: Found key in /fixture/known_hosts:1\ndebug1: SSH2_MSG_SERVICE_ACCEPT received\n');
  child.stderr.write('debug1: Entering interactive session.\n');
}

beforeEach(() => {
  vi.useFakeTimers();
  children = [];
  mocks.spawn.mockImplementation(() => { const child = new FakeProcess(); children.push(child); return child; });
  mocks.mkdtemp.mockResolvedValue('/fixture/private-ssh');
  mocks.chmod.mockResolvedValue(undefined);
  mocks.rm.mockResolvedValue(undefined);
  mocks.readFile.mockResolvedValue(`host.example ssh-ed25519 ${key.toString('base64')}\n`);
});
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('system OpenSSH transport', () => {
  it('reuses a verified GSSAPI connection for commands and preserves exit status and separate output', async () => {
    const trusted = new Map<string, string>();
    const host = new RemoteHost(config, { logger, hostKeys: { reload() {},
      async get(id) { return trusted.get(id) ?? null; }, async set(id, fp) { trusted.set(id, fp); } } });
    const connected = host.connect();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    authenticate(children[0]!);
    await connected;
    expect(host.snapshot()).toMatchObject({ status: 'ready', lastAuthLabel: 'system-openssh' });
    expect((await host.captureReadyHostKey()).fingerprint).toBe(fingerprint);
    expect(mocks.spawn.mock.calls[0]![1]).toEqual(expect.arrayContaining([
      'StrictHostKeyChecking=yes', 'GSSAPIAuthentication=yes', 'GSSAPIDelegateCredentials=no', 'BatchMode=yes',
    ]));
    const executed = host.exec('command', { env: { VALUE: "a'b $HOME" }, input: 'input' });
    const child = children[1]!;
    expect(mocks.spawn.mock.calls[1]![1]).toEqual(expect.arrayContaining(['ProxyCommand=false', "export VALUE='a'\\''b $HOME'; command"]));
    child.stdout.write(Buffer.from('output'));
    child.stderr.write(Buffer.from('diagnostic'));
    await vi.advanceTimersByTimeAsync(0);
    child.emit('close', 7, null);
    expect(await executed).toEqual({ stdout: 'output', stderr: 'diagnostic', exitCode: 7, signal: null });
    await host.disconnect();
    await vi.waitFor(() => expect(mocks.rm).toHaveBeenCalledWith('/fixture/private-ssh', { recursive: true, force: true }));
  });

  it('refuses a host key that does not match the key verified by system OpenSSH', async () => {
    const client = new OpenSshClient(config);
    const verify = vi.fn((_key: Buffer, callback: (valid: boolean) => void) => callback(true));
    const error = new Promise<Error>(resolve => client.once('error', resolve));
    const ready = vi.fn(); client.on('ready', ready);
    client.connect({ hostVerifier: verify });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    authenticate(children[0]!, 'SHA256:wrong');
    expect(await error).toMatchObject({ code: 'SSH_OPENSSH_HOST_KEY' });
    expect(verify).not.toHaveBeenCalled(); expect(ready).not.toHaveBeenCalled();
    client.end();
  });

  it('keeps Cindy host trust enforcement when terminal SSH already trusts the host', async () => {
    const host = new RemoteHost(config, { logger, hostKeys: { reload() {}, async get() { return null; }, async set() { throw new Error('must not write'); } } });
    const rejected = expect(host.connect({ allowFirstTrust: false })).rejects.toMatchObject({ code: 'SSH_HOST_UNVERIFIED' });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    authenticate(children[0]!);
    await rejected;
    expect(host.getStatus()).toBe('failed');
    await host.disconnect();
  });

  it('does not become ready after cancellation during an asynchronous host key check', async () => {
    const client = new OpenSshClient(config);
    let finish: ((valid: boolean) => void) | undefined;
    const ready = vi.fn(); client.on('ready', ready);
    client.connect({ hostVerifier: (_key: Buffer, callback: (valid: boolean) => void) => { finish = callback; } });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    authenticate(children[0]!);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    client.end(); finish!(true);
    await vi.waitFor(() => expect(mocks.rm).toHaveBeenCalled());
    expect(ready).not.toHaveBeenCalled();
  });

  it('reports an expired or unavailable Kerberos credential without exposing raw SSH diagnostics', async () => {
    const client = new OpenSshClient(config);
    const error = new Promise<Error>(resolve => client.once('error', resolve));
    client.connect({});
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.stderr.write('private-credential-detail: Permission denied (gssapi-with-mic).\n');
    children[0]!.emit('close', 255, null);
    expect(await error).toMatchObject({ code: 'SSH_OPENSSH_AUTH_REQUIRED', message: expect.stringContaining('Kerberos') });
    expect((await error).message).not.toContain('private-credential-detail');
  });

  it('keeps Kerberos recovery guidance and does not retry a rejected credential', async () => {
    const host = new RemoteHost(config, { logger });
    const connected = expect(host.connect()).rejects.toThrow('Refresh your Kerberos ticket');
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.stderr.write('Permission denied (gssapi-with-mic).\n');
    children[0]!.emit('close', 255, null);
    await connected;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(children).toHaveLength(1);
    expect(host.getStatus()).toBe('failed');
    await host.disconnect();
  });

  it('terminates a connection that never completes within the configured deadline', async () => {
    const client = new OpenSshClient(config);
    const error = new Promise<Error>(resolve => client.once('error', resolve));
    client.connect({ readyTimeout: 500 });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(500);
    expect(await error).toMatchObject({ code: 'SSH_OPENSSH_TIMEOUT' });
    expect(children[0]!.kill).toHaveBeenCalled();
  });

  it('quotes environment values and rejects executable environment variable names', () => {
    expect(openSshCommand('cat', { VALUE: "a'b $(touch /unwanted)" })).toBe("export VALUE='a'\\''b $(touch /unwanted)'; cat");
    expect(() => openSshCommand('cat', { 'VALUE;command': 'x' })).toThrow('Invalid SSH environment');
    expect(() => openSshCommand('cat', { VALUE: '\0' })).toThrow('NUL');
  });
});
