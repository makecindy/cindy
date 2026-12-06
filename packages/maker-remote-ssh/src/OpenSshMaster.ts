import { randomBytes } from 'node:crypto';
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { openSshCommand } from './openSshCommand.js';
import { openSshReverseRelay } from './openSshReverseRelay.js';

const ssh = '/usr/bin/ssh';
const sshKeygen = '/usr/bin/ssh-keygen';
const execFileAsync = promisify(execFile);
const remoteDirectory = /^\/tmp\/cindy-forward\.[A-Za-z0-9]{8}$/u;

interface EffectiveOpenSshConfig {
  hostKeyAlias?: string;
  knownHostsFiles: string[];
}

async function resolveEffectiveGssapiConfig(endpoint: SshEndpoint): Promise<EffectiveOpenSshConfig | undefined> {
  if (!endpoint.id || endpoint.id.startsWith('-') || /[\s\x00]/u.test(endpoint.id)) return undefined;
  const result = await execFileAsync(ssh, ['-G', endpoint.id], {
    timeout: 2_000,
    maxBuffer: 128 * 1024,
  }).catch(() => undefined);
  if (!result) return undefined;
  const lines = result.stdout.split('\n');
  const value = (name: string) => lines
    .find((line) => line.startsWith(name + ' '))?.slice(name.length + 1).trim();
  const values = (name: string) => lines
    .filter((line) => line.startsWith(name + ' '))
    .map((line) => line.slice(name.length + 1).trim());
  if (
    value('gssapiauthentication') !== 'yes'
    || value('hostname') !== endpoint.hostname
    || value('user') !== endpoint.user
    || value('port') !== String(endpoint.port)
  ) {
    return undefined;
  }
  const rawAlias = value('hostkeyalias');
  const hostKeyAlias = rawAlias && rawAlias !== 'none' ? rawAlias : undefined;
  const candidates = new Set<string>();
  for (const raw of [...values('userknownhostsfile'), ...values('globalknownhostsfile')]) {
    if (!raw || raw === 'none' || raw === '/dev/null') continue;
    const parts = raw.split(/\s+/u);
    for (const part of parts) {
      if (part && part !== 'none' && part !== '/dev/null' && !part.startsWith('-')) {
        candidates.add(part);
      }
    }
    if (parts.length > 1 && !raw.startsWith('-')) candidates.add(raw);
  }
  return { hostKeyAlias, knownHostsFiles: [...candidates] };
}

type CommandState =
  | { kind: 'starting'; abort: AbortController }
  | { kind: 'ready'; socket: Socket; pending: Promise<void> };

function waitForReady(stream: Readable, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('readable', read);
      stream.off('end', fail);
      stream.off('close', fail);
      stream.off('error', fail);
      signal.removeEventListener('abort', aborted);
    };
    const fail = () => { cleanup(); reject(new Error('OpenSSH exec closed before remote readiness')); };
    const aborted = () => { cleanup(); reject(signal.reason); };
    const read = () => {
      const byte: Buffer | null = stream.read(1);
      if (!byte) return;
      cleanup();
      if (byte[0] === 1) resolve();
      else reject(new Error('OpenSSH exec returned an invalid readiness response'));
    };
    stream.on('readable', read).once('end', fail).once('close', fail).once('error', fail);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    else read();
  });
}

interface SshEndpoint {
  id: string;
  hostname: string;
  user: string;
  port: number;
}

interface ReverseForwardOptions {
  localHost: string;
  localPort: number;
  remotePort: number;
}

export interface OpenSshReverseForward {
  remotePort: number;
  closed: Promise<void>;
  close(): Promise<void>;
}

function shellArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function waitForRelay(child: ChildProcessWithoutNullStreams): Promise<number> {
  return new Promise((resolve, reject) => {
    const output = createInterface({ input: child.stdout });
    const timer = setTimeout(() => fail(), 8_000);
    const finish = () => {
      clearTimeout(timer);
      output.close();
    };
    const fail = () => {
      finish();
      reject(new Error('OpenSSH reverse relay did not start'));
    };
    child.stderr.resume();
    child.stdin.on('error', fail);
    child.once('error', fail);
    child.once('close', fail);
    output.once('line', (line) => {
      const port = Number(line);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        fail();
        return;
      }
      finish();
      resolve(port);
    });
  });
}
const connectTimeoutMs = 10_000;
const readCommand = [
  'IFS= read -r command',
  'command=$(printf %s "$command" | base64 --decode)',
].join(' && ');

/** An application-owned session for an alias already trusted by system OpenSSH. */
export class OpenSshMaster {
  private readonly commands = new Map<ChildProcessWithoutNullStreams, CommandState>();
  private readonly forwards = new Set<() => Promise<void>>();
  private closing: Promise<void> | undefined;

  private constructor(
    private readonly endpoint: Readonly<SshEndpoint>,
    private readonly directory: string,
    private readonly master: ChildProcess,
    private readonly stopped: Promise<void>,
  ) {}

  get closed(): Promise<void> { return this.stopped; }

  static async configSupportsGssapi(endpoint: SshEndpoint): Promise<boolean> {
    return (await resolveEffectiveGssapiConfig(endpoint)) !== undefined;
  }

  /** Read-only check against OpenSSH's configured known_hosts files; never connects or modifies trust. */
  static async hasKnownHostKey(endpoint: SshEndpoint): Promise<boolean> {
    const config = await resolveEffectiveGssapiConfig(endpoint);
    if (!config || config.knownHostsFiles.length === 0) return false;
    const lookupHost = config.hostKeyAlias
      ?? (endpoint.port === 22 ? endpoint.hostname : `[${endpoint.hostname}]:${endpoint.port}`);
    if (!lookupHost || lookupHost.startsWith('-') || /[\s\x00]/u.test(lookupHost)) return false;
    for (const file of config.knownHostsFiles) {
      const result = await execFileAsync(sshKeygen, ['-F', lookupHost, '-f', file], {
        timeout: 2_000,
        maxBuffer: 128 * 1024,
      }).catch(() => undefined);
      if (!result) continue;
      const trusted = result.stdout
        .split('\n')
        .map((line) => line.trim())
        .some((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('@revoked '));
      if (trusted) return true;
    }
    return false;
  }

  static async connect(endpoint: SshEndpoint): Promise<OpenSshMaster> {
    const { id: alias, hostname, user, port } = endpoint;
    if (!alias || alias.startsWith('-') || /[\s\x00]/u.test(alias)) {
      throw new Error('Invalid OpenSSH host alias');
    }

    const directory = await mkdtemp('/tmp/cindy-ssh-');
    const socket = join(directory, 'control');
    const master = spawn(ssh, [
      '-M', '-N', '-S', socket, '-l', user, '-p', String(port),
      '-o', 'HostName=' + hostname,
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ControlPersist=no',
      '-o', 'ForkAfterAuthentication=no',
      '-o', 'PermitLocalCommand=no',
      '-o', 'RemoteCommand=none',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'GSSAPIDelegateCredentials=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no',
      alias,
    ], { stdio: 'ignore' });
    let exited = false;
    const stopped = new Promise<void>((resolve) => {
      master.once('error', () => { exited = true; });
      master.once('close', () => {
        exited = true;
        resolve();
      });
    });
    const connection = new OpenSshMaster({ id: alias, hostname, user, port }, directory, master, stopped);
    void stopped.then(() => connection.close()).catch(() => {});
    try {
      const deadline = Date.now() + connectTimeoutMs;
      while (!exited && Date.now() < deadline) {
        if (await connection.check()) return connection;
        await delay(80);
      }
      throw new Error('OpenSSH could not establish a trusted, non-interactive connection');
    } catch (error) {
      await connection.close();
      throw error;
    }
  }

  private muxOptions(): string[] {
    return [
      '-F', '/dev/null',
      '-S', join(this.directory, 'control'),
      '-o', 'BatchMode=yes',
      '-o', 'ProxyCommand=false',
      '-o', 'ControlMaster=no',
      '-o', 'PermitLocalCommand=no',
      '-o', 'RemoteCommand=none',
    ];
  }

  private check(): Promise<boolean> {
    const child = spawn(ssh, [...this.muxOptions(), '-O', 'check', this.endpoint.id], {
      stdio: 'ignore',
      timeout: 1_000,
    });
    return new Promise((resolve) => {
      child.once('error', () => resolve(false));
      child.once('exit', (code) => resolve(code === 0));
    });
  }

  /** Send command text through stdin and wait for the remote wrapper to acknowledge setup. */
  async exec(
    command: string,
    options?: { env?: Record<string, string>; pty?: boolean; timeoutMs?: number },
  ): Promise<ChildProcessWithoutNullStreams> {
    if (this.closing) throw new Error('OpenSSH connection is closing');
    if (options?.pty) throw new Error('OpenSSH remote PTY is unavailable');
    const environment = Object.entries(options?.env ?? {}).map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error('Invalid remote environment variable');
      return 'export ' + name + '=' + shellArgument(value) + ';';
    }).join(' ');
    const payload = environment + ' ' + command;
    const id = randomBytes(16).toString('hex');
    const directory = '/tmp/cindy-command.' + id;
    const localSocket = join(this.directory, 'signal.' + id);
    const spec = localSocket + ':' + directory + '/control';
    const remoteCommand = readCommand + ' && exec python3 -c ' + shellArgument(openSshCommand)
      + ' ' + directory + ' "$command"';
    const child = spawn(ssh, [
      ...this.muxOptions(), '-T', '-o', 'ClearAllForwardings=yes', this.endpoint.id, remoteCommand,
    ], { stdio: 'pipe' });
    const abort = new AbortController();
    let socket: Socket | undefined;
    let forwarded = Promise.resolve();
    let cleaning: Promise<void> | undefined;
    const cleanup = () => cleaning ??= (async () => {
      socket?.destroy();
      await forwarded.catch(() => {});
      await this.control('cancel', spec, '-L').catch(() => {});
      await rm(localSocket, { force: true }).catch(() => {});
    })();
    this.commands.set(child, { kind: 'starting', abort });
    child.once('close', () => {
      this.commands.delete(child);
      abort.abort(new Error('OpenSSH exec closed before remote readiness'));
      void cleanup();
    });
    // Guards also absorb teardown errors between setup failure and process close.
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.on('error', () => {});
    const onError = () => abort.abort(new Error('OpenSSH exec failed before remote readiness'));
    const stop = () => { socket?.destroy(); child.kill(); };
    child.stdin.once('error', onError);
    child.once('error', onError);
    abort.signal.addEventListener('abort', stop, { once: true });
    const timeoutMs = options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 8_000;
    const timer = setTimeout(() => abort.abort(new Error(`OpenSSH exec setup timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const ready = waitForReady(child.stdout, abort.signal);
      child.stdin.write(Buffer.from(payload).toString('base64') + '\n');
      await ready;
      child.stdout.pause();
      abort.signal.throwIfAborted();
      // Keep the mux request alive until its reply so teardown can cancel a
      // late success. Only the caller's wait is aborted at the setup deadline.
      forwarded = this.control('forward', spec, '-L');
      await new Promise<void>((resolve, reject) => {
        const cancelled = () => reject(abort.signal.reason);
        abort.signal.addEventListener('abort', cancelled, { once: true });
        void forwarded.then(resolve, reject).finally(() => abort.signal.removeEventListener('abort', cancelled));
        if (abort.signal.aborted) cancelled();
      });
      abort.signal.throwIfAborted();
      socket = createConnection(localSocket);
      socket.on('error', () => {});
      await waitForReady(socket, abort.signal);
      abort.signal.throwIfAborted();
      if (this.closing) throw new Error('OpenSSH connection closed during command setup');
      this.commands.set(child, { kind: 'ready', socket, pending: Promise.resolve() });
      // No workload starts before its independent signal channel is reserved.
      child.stdin.write(Buffer.from([1]));
      return child;
    } catch (error) {
      abort.abort();
      // Teardown must not extend the caller's setup deadline.
      void cleanup();
      throw error;
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener('abort', stop);
      child.stdin.off('error', onError);
      child.off('error', onError);
    }
  }

  async signal(child: ChildProcessWithoutNullStreams, requestedSignal: string): Promise<void> {
    const command = this.commands.get(child);
    if (command?.kind !== 'ready') return;
    const signal = requestedSignal.replace(/^SIG/, '');
    if (!/^[A-Z][A-Z0-9]{0,15}$/u.test(signal)) throw new Error('Invalid remote command signal');
    const operation = command.pending.then(async () => {
      if (command.socket.destroyed) throw new Error('OpenSSH signal channel is closed');
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 8_000);
      try {
        const acknowledged = waitForReady(command.socket, abort.signal);
        command.socket.write(signal + '\n');
        await acknowledged;
      } catch (error) {
        command.socket.destroy();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    });
    command.pending = operation.catch(() => {});
    await operation.catch(() => {
      throw new Error('OpenSSH remote command signal could not be delivered');
    });
  }

  private async runCommand(command: string): Promise<string> {
    const deadline = Date.now() + 8_000;
    const child = await this.exec(command, { timeoutMs: 8_000 });
    child.stdin.on('error', () => {});
    child.stderr.resume();
    return new Promise((resolve, reject) => {
      let stdout = '';
      const stop = () => {
        void this.signal(child, 'TERM').then(() => child.kill(), () => child.kill());
      };
      const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.length > 4096) stop();
      });
      child.once('error', reject);
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout.trim());
        else reject(new Error('OpenSSH reverse relay setup command failed'));
      });
      child.stdin.end();
    });
  }

  private async control(command: 'forward' | 'cancel', spec: string, direction: '-R' | '-L' = '-R'): Promise<void> {
    await execFileAsync(ssh, [
      ...this.muxOptions(), '-o', 'ExitOnForwardFailure=yes',
      '-O', command, direction, spec, this.endpoint.id,
    ], { timeout: 8_000 });
  }

  async openReverseForward(options: ReverseForwardOptions): Promise<OpenSshReverseForward> {
    const { localHost, localPort, remotePort } = options;
    if (!['127.0.0.1', '::1', 'localhost'].includes(localHost)
        || !Number.isInteger(localPort) || localPort < 1 || localPort > 65_535
        || !Number.isInteger(remotePort) || remotePort < 0 || remotePort > 65_535) {
      throw new Error('Invalid loopback reverse forwarding endpoint');
    }
    if (this.closing) throw new Error('OpenSSH connection is closing');

    // Each permanent relay gets its own transport: even MaxSessions=1 must leave
    // the command master and other reverse forwards usable. Register teardown
    // before awaiting connect so owner disconnect finishes the forward's remote
    // cleanup while its dedicated transport is still open, then closes it.
    const connecting = OpenSshMaster.connect(this.endpoint);
    let activeForward: OpenSshReverseForward | undefined;
    let starting: Promise<OpenSshReverseForward | undefined> | undefined;
    let releasing: Promise<void> | undefined;
    // A local socket-directory cleanup failure must not suppress the already
    // closed forward's notification or prevent its keeper from recovering.
    const release = () => releasing ??= connecting.then(connection => connection.close()).catch(() => {})
      .finally(() => this.forwards.delete(teardown));
    const teardown = async (): Promise<void> => {
      const forward = activeForward ?? (starting ? await starting : undefined);
      await forward?.close().catch(() => {});
      await release();
    };
    this.forwards.add(teardown);
    try {
      const connection = await connecting;
      if (this.closing) throw new Error('OpenSSH connection is closing');
      const startPromise = connection.startReverseForward(options);
      starting = startPromise.catch(() => undefined);
      const forward = await startPromise;
      activeForward = forward;
      if (this.closing) {
        await forward.close();
        throw new Error('OpenSSH connection is closing');
      }
      const closed = forward.closed.finally(release);
      return {
        remotePort: forward.remotePort,
        closed,
        close: async () => { await forward.close(); await closed; },
      };
    } catch (error) {
      await teardown().catch(() => {});
      throw error;
    }
  }

  private async startReverseForward({ localHost, localPort, remotePort }: ReverseForwardOptions): Promise<OpenSshReverseForward> {
    const directory = await this.runCommand('umask 077; mktemp -d /tmp/cindy-forward.XXXXXXXX');
    if (!remoteDirectory.test(directory)) throw new Error('Unexpected remote temporary directory');

    const socket = directory + '/forward';
    const destination = localHost === '::1' ? '[::1]' : localHost;
    const spec = socket + ':' + destination + ':' + localPort;
    let relay: ChildProcessWithoutNullStreams | undefined;
    let relayExited: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const close = () => closing ??= (async () => {
      clearInterval(heartbeat);
      if (relay) {
        relay.stdin.end();
        await this.signal(relay, 'TERM').catch(() => {});
        relay.kill();
        if (relayExited) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            relayExited,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2_000);
              timer.unref();
            }),
          ]);
          clearTimeout(timer);
        }
      }
      await this.control('cancel', spec).catch(() => {});
      await this.runCommand('rm -f ' + socket + ' && { [ ! -d ' + directory + ' ] || rmdir ' + directory + '; }').catch(() => {});
    })();

    try {
      await this.control('forward', spec);
      relay = await this.exec('exec python3 -c ' + shellArgument(openSshReverseRelay) + ' ' + socket + ' ' + remotePort, { timeoutMs: 8_000 });
      relayExited = new Promise<void>((resolve) => relay?.once('close', () => resolve()));
      const boundPort = await waitForRelay(relay);
      // A half-open SSH session may never deliver EOF. Stop its remote listener
      // within 30s of losing these heartbeats, even if the old sshd stays alive.
      heartbeat = setInterval(() => {
        if (relay && !relay.stdin.destroyed && !relay.stdin.writableNeedDrain) relay.stdin.write('.');
      }, 5_000);
      heartbeat.unref();
      const closed = relayExited.then(close);
      return { remotePort: boundPort, close, closed };
    } catch (error) {
      await close();
      throw error;
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.stop();
  }

  private async stop(): Promise<void> {
    await Promise.allSettled([
      ...[...this.forwards].map(teardown => teardown()),
      ...[...this.commands.keys()].map(async (child) => {
        const state = this.commands.get(child);
        try {
          if (state?.kind === 'starting') state.abort.abort(new Error('OpenSSH connection is closing'));
          else await this.signal(child, 'TERM');
        }
        finally { child.kill(); }
      }),
    ]);
    if (this.master.exitCode === null && this.master.signalCode === null) {
      this.master.kill();
      const timer = setTimeout(() => this.master.kill('SIGKILL'), 2_000);
      timer.unref();
      await this.stopped;
      clearTimeout(timer);
    }
    await this.stopped;
    await rm(this.directory, { recursive: true, force: true });
  }
}
