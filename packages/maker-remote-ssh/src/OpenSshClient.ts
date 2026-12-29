import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { ConnectConfig } from 'ssh2';
import type { HostConfig } from './types.js';
import type { RemoteChannel, RemoteClient } from './transport.js';

function transportError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function quote(value: string): string {
  if (value.includes('\0')) throw new Error('SSH command values must not contain NUL');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function openSshCommand(command: string, env?: Record<string, string>): string {
  const exports = Object.entries(env ?? {}).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid SSH environment variable name');
    return `export ${key}=${quote(value)};`;
  });
  return exports.length ? `${exports.join(' ')} ${command}` : command;
}

class ProcessChannel extends Duplex implements RemoteChannel {
  readonly stderr = new PassThrough();

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    super({ emitClose: false });
    child.stdout.on('data', (chunk: Buffer) => { if (!this.push(chunk)) child.stdout.pause(); });
    child.stdout.on('end', () => this.push(null));
    child.stderr.pipe(this.stderr);
    child.on('error', (error) => this.destroy(error));
    child.on('close', (code, signal) => this.emit('close', code, signal));
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') this.destroy(error);
    });
  }

  override _read(): void { this.child.stdout.resume(); }
  override _write(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.child.stdin.write(chunk, encoding, callback);
  }
  override _final(callback: (error?: Error | null) => void): void { this.child.stdin.end(callback); }
  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    this.child.kill();
    callback(error);
  }
  signal(name: string): void { this.child.kill((name.startsWith('SIG') ? name : `SIG${name}`) as NodeJS.Signals); }
  close(): void { this.destroy(); }
}

interface Forward {
  server: net.Server;
  sockets: Set<net.Socket>;
  specification: string;
}

export class OpenSshClient extends EventEmitter implements RemoteClient {
  private process: ChildProcessWithoutNullStreams | null = null;
  private directory: string | null = null;
  private socket: string | null = null;
  private ended = false;
  private ready = false;
  private readonly children = new Set<ChildProcessWithoutNullStreams>();
  private readonly forwards = new Map<number, Forward>();

  constructor(private readonly host: HostConfig) { super(); }

  connect(config: ConnectConfig): this {
    void this.start(config).catch((error: Error) => {
      if (!this.ended) this.emit('error', error);
      this.end();
    });
    return this;
  }

  private targetArgs(): string[] {
    if (!this.host.id || /[\s\0]/.test(this.host.id) || !this.host.hostname
      || /[\s\0]/.test(this.host.hostname) || !this.host.user || /[\s\0]/.test(this.host.user)
      || !Number.isInteger(this.host.port) || this.host.port < 1 || this.host.port > 65535) {
      throw new Error('Invalid OpenSSH target');
    }
    return ['-o', `HostName=${this.host.hostname}`, '-p', String(this.host.port), '-l', this.host.user,
      ...(this.host.hostKeyAlias ? ['-o', `HostKeyAlias=${this.host.hostKeyAlias}`] : [])];
  }

  private run(args: string[]): ChildProcessWithoutNullStreams {
    const child = spawn('ssh', args, { stdio: 'pipe', windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
    this.children.add(child);
    child.once('close', () => this.children.delete(child));
    return child;
  }

  private async start(config: ConnectConfig): Promise<void> {
    const target = this.targetArgs();
    this.directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-'));
    await fs.chmod(this.directory, 0o700);
    if (this.ended) { await this.cleanup(); return; }
    this.socket = path.join(this.directory, 'mux');
    const child = this.run(['-v', '-M', '-S', this.socket, '-N',
      '-o', 'ControlPersist=no', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'GSSAPIAuthentication=yes', '-o', 'GSSAPIDelegateCredentials=no',
      '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes',
      ...(this.host.userKnownHostsFile ? ['-o', `UserKnownHostsFile=${this.host.userKnownHostsFile}`] : []),
      ...target, '--', this.host.id]);
    this.process = child;
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let fingerprint: string | undefined;
    let keyLocation: { file: string; line: number } | undefined;
    let failure = transportError('SSH_OPENSSH_CONNECTION_FAILED', 'System OpenSSH could not establish the connection. Check terminal SSH access.');
    let verifying = false;
    const timer = setTimeout(() => {
      if (!this.ready && !this.ended) {
        this.emit('error', transportError('SSH_OPENSSH_TIMEOUT', 'System OpenSSH connection timed out.'));
        this.end();
      }
    }, config.readyTimeout ?? 20_000);
    child.once('close', () => {
      clearTimeout(timer);
      if (!this.ready && !this.ended) this.emit('error', failure);
      this.ended = true;
      this.ready = false;
      void this.cleanup();
      this.emit('close');
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      failure = transportError(error.code === 'ENOENT' ? 'SSH_OPENSSH_UNAVAILABLE' : 'SSH_OPENSSH_CONNECTION_FAILED',
        error.code === 'ENOENT' ? 'System OpenSSH is not installed or is unavailable on PATH.' : 'System OpenSSH could not start.');
      if (!this.ended) this.emit('error', failure);
      this.end();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      pending += decoder.write(chunk);
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        const key = /Server host key: \S+ (SHA256:\S+)/.exec(line);
        if (key) fingerprint = key[1];
        const location = /Found key in (.+):(\d+)$/.exec(line);
        if (location) keyLocation = { file: location[1]!, line: Number(location[2]) };
        if (line.includes('Connection established.')) this.emit('connect');
        if (line.includes('SSH2_MSG_SERVICE_ACCEPT received')) this.emit('handshake');
        if (/Permission denied|No credentials|No Kerberos credentials/i.test(line)) {
          failure = transportError('SSH_OPENSSH_AUTH_REQUIRED', 'System OpenSSH could not sign in. Refresh your Kerberos ticket with your usual login or kinit, then verify terminal SSH access.');
        }
        if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(line)) {
          failure = transportError('SSH_OPENSSH_HOST_KEY', 'System OpenSSH refused the host key. Verify this host in terminal SSH before connecting with Cindy.');
        }
        if (line.includes('Entering interactive session.') && !verifying) {
          verifying = true;
          void this.verify(config, fingerprint, keyLocation).then((valid) => {
            if (this.ended) return;
            if (!valid) {
              this.emit('error', transportError('SSH_OPENSSH_HOST_KEY', 'System OpenSSH host key could not be verified by Cindy.'));
              this.end();
              return;
            }
            clearTimeout(timer);
            this.ready = true;
            this.emit('ready');
          }).catch(() => {
            if (!this.ended) this.emit('error', transportError('SSH_OPENSSH_HOST_KEY', 'System OpenSSH trusted host key could not be read.'));
            this.end();
          });
        }
      }
      if (pending.length > 16_384) pending = '';
    });
  }

  private async verify(config: ConnectConfig, fingerprint: string | undefined,
    location: { file: string; line: number } | undefined): Promise<boolean> {
    if (!fingerprint || !location || !config.hostVerifier || this.ended) return false;
    const contents = await fs.readFile(location.file, 'utf8');
    const fields = contents.split(/\r?\n/)[location.line - 1]?.trim().split(/\s+/) ?? [];
    const offset = fields[0]?.startsWith('@') ? 1 : 0;
    const encoded = fields[offset + 2];
    if (!encoded) return false;
    const key = Buffer.from(encoded, 'base64');
    const actual = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    if (actual !== fingerprint || this.ended) return false;
    return await new Promise<boolean>((resolve) => {
      const verify = config.hostVerifier as (key: Buffer, callback: (valid: boolean) => void) => boolean | void;
      const result = verify(key, resolve);
      if (typeof result === 'boolean') resolve(result);
    });
  }

  private multiplexArgs(): string[] {
    if (!this.ready || this.ended || !this.socket) throw new Error('OpenSSH connection is not ready');
    return ['-S', this.socket, '-o', 'ControlMaster=no', '-o', 'BatchMode=yes',
      '-o', 'ProxyCommand=false', ...this.targetArgs()];
  }

  exec(command: string, options: { env?: Record<string, string>; pty?: boolean | object },
    callback: (error: Error | undefined, channel: RemoteChannel) => void): void {
    const args = [...this.multiplexArgs(), options.pty ? '-tt' : '-T', '--', this.host.id, openSshCommand(command, options.env)];
    const channel = new ProcessChannel(this.run(args));
    callback(undefined, channel);
  }

  private control(action: 'forward' | 'cancel', specification: string): Promise<void> {
    const child = this.run([...this.multiplexArgs(), '-O', action, '-R', specification, '--', this.host.id]);
    child.stdout.resume();
    child.stderr.resume();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('OpenSSH forwarding request timed out')); }, 8_000);
      child.once('error', () => { clearTimeout(timer); reject(new Error('OpenSSH forwarding request could not start')); });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(); else reject(new Error('OpenSSH forwarding request was refused'));
      });
    });
  }

  forwardIn(address: string, port: number, callback: (error: Error | undefined, port: number) => void): void {
    void this.openForward(address, port).then(() => callback(undefined, port), (error: Error) => callback(error, port));
  }

  private async openForward(address: string, port: number): Promise<void> {
    if (address !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('OpenSSH forwards require a loopback address and a concrete port');
    }
    this.multiplexArgs();
    if (this.forwards.has(port)) throw new Error('OpenSSH remote port is already forwarded');
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      const accept = () => Object.assign(socket, { close: () => socket.destroy() });
      const reject = () => socket.destroy();
      if (this.ended || !this.ready) { reject(); return; }
      this.emit('tcp connection', { destIP: address, destPort: port, srcIP: '127.0.0.1', srcPort: socket.remotePort ?? 0 }, accept, reject);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    const localPort = (server.address() as net.AddressInfo).port;
    const forward = { server, sockets, specification: `${address}:${port}:127.0.0.1:${localPort}` };
    this.forwards.set(port, forward);
    try {
      await this.control('forward', forward.specification);
      if (this.ended) throw new Error('OpenSSH connection ended while forwarding');
    } catch (error) {
      this.closeForward(port);
      throw error;
    }
  }

  unforwardIn(_address: string, port: number, callback: (error?: Error | null) => void): void {
    const forward = this.forwards.get(port);
    if (!forward) { callback(); return; }
    void this.control('cancel', forward.specification).then(() => {
      this.closeForward(port);
      callback();
    }, (error: Error) => { this.closeForward(port); callback(error); });
  }

  private closeForward(port: number): void {
    const forward = this.forwards.get(port);
    if (!forward) return;
    this.forwards.delete(port);
    for (const socket of forward.sockets) socket.destroy();
    forward.server.close();
  }

  end(): this {
    this.ended = true;
    this.ready = false;
    for (const child of this.children) child.kill();
    for (const port of this.forwards.keys()) this.closeForward(port);
    if (!this.process) void this.cleanup();
    return this;
  }

  private async cleanup(): Promise<void> {
    for (const child of this.children) child.kill();
    for (const port of this.forwards.keys()) this.closeForward(port);
    const directory = this.directory;
    this.directory = null;
    this.socket = null;
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
}
