import { randomBytes } from 'node:crypto';
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { openSshCommand, signalOpenSshCommand } from './openSshCommand.js';
import { openSshReverseRelay } from './openSshReverseRelay.js';

const ssh = '/usr/bin/ssh';
const execFileAsync = promisify(execFile);
const remoteDirectory = /^\/tmp\/cindy-forward\.[A-Za-z0-9]{8}$/u;

interface SshEndpoint {
  id: string;
  hostname: string;
  user: string;
  port: number;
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
  private readonly commands = new Map<ChildProcessWithoutNullStreams, { directory: string; ready: boolean }>();
  private closing: Promise<void> | undefined;

  private constructor(
    private readonly alias: string,
    private readonly directory: string,
    private readonly master: ChildProcess,
    private readonly stopped: Promise<void>,
  ) {}

  get closed(): Promise<void> { return this.stopped; }

  static async configSupportsGssapi(endpoint: SshEndpoint): Promise<boolean> {
    if (endpoint.id.startsWith('-') || /[\s\x00]/u.test(endpoint.id)) return false;
    const result = await execFileAsync(ssh, ['-G', endpoint.id], {
      timeout: 2_000,
      maxBuffer: 128 * 1024,
    }).catch(() => undefined);
    if (!result) return false;
    const value = (name: string) => result.stdout.split('\n')
      .find((line) => line.startsWith(name + ' '))?.slice(name.length + 1);
    return value('gssapiauthentication') === 'yes'
      && value('hostname') === endpoint.hostname
      && value('user') === endpoint.user
      && value('port') === String(endpoint.port);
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
    const connection = new OpenSshMaster(alias, directory, master, stopped);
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
    const child = spawn(ssh, [...this.muxOptions(), '-O', 'check', this.alias], {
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
    const directory = '/tmp/cindy-command.' + randomBytes(16).toString('hex');
    const remoteCommand = readCommand + ' && exec python3 -c ' + shellArgument(openSshCommand)
      + ' ' + directory + ' "$command"';
    const child = spawn(ssh, [
      ...this.muxOptions(), '-T', '-o', 'ClearAllForwardings=yes', this.alias, remoteCommand,
    ], { stdio: 'pipe' });
    const commandState = { directory, ready: false };
    this.commands.set(child, commandState);
    child.once('close', () => this.commands.delete(child));
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = options?.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => fail(new Error(`OpenSSH exec setup timed out after ${options.timeoutMs}ms`)), options.timeoutMs)
        : undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        child.stdout.off('readable', onReadable);
        child.stdout.off('end', onEnd);
        child.stdout.off('error', onError);
        child.stdin.off('error', onError);
        child.off('error', onError);
        child.off('close', onEnd);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        // Absorb teardown errors until close, after the setup caller has left.
        child.stdin.on('error', () => {});
        child.stdout.on('error', () => {});
        child.on('error', () => {});
        child.kill();
        reject(error);
      };
      const onError = () => fail(new Error('OpenSSH exec failed before remote readiness'));
      const onEnd = () => fail(new Error('OpenSSH exec closed before remote readiness'));
      const onReadable = () => {
        const ready: Buffer | null = child.stdout.read(1);
        if (!ready) return;
        if (this.closing) {
          fail(new Error('OpenSSH connection closed during command setup'));
          return;
        }
        if (ready[0] !== 1) {
          fail(new Error('OpenSSH exec returned an invalid readiness response'));
          return;
        }
        settled = true;
        cleanup();
        // Leave command bytes buffered until the caller installs its listeners.
        child.stdout.pause();
        commandState.ready = true;
        child.stdin.write(Buffer.from([1]));
        resolve();
      };
      child.stdout.on('readable', onReadable);
      child.stdout.once('end', onEnd);
      child.stdout.once('error', onError);
      child.stdin.once('error', onError);
      child.once('error', onError);
      child.once('close', onEnd);
      child.stdin.write(Buffer.from(payload).toString('base64') + '\n');
    });
    return child;
  }

  async signal(child: ChildProcessWithoutNullStreams, requestedSignal: string): Promise<void> {
    const command = this.commands.get(child);
    if (!command?.ready) return;
    const signal = requestedSignal.replace(/^SIG/, '');
    if (!/^[A-Z][A-Z0-9]{0,15}$/u.test(signal)) throw new Error('Invalid remote command signal');
    const remoteCommand = 'python3 -c ' + shellArgument(signalOpenSshCommand)
      + ' ' + command.directory + ' ' + signal;
    await execFileAsync(ssh, [
      ...this.muxOptions(), '-T', '-o', 'ClearAllForwardings=yes', this.alias, remoteCommand,
    ], { timeout: 8_000, maxBuffer: 4_096 }).catch(() => {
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

  private async control(command: 'forward' | 'cancel', spec: string): Promise<void> {
    await execFileAsync(ssh, [
      ...this.muxOptions(), '-o', 'ExitOnForwardFailure=yes',
      '-O', command, '-R', spec, this.alias,
    ], { timeout: 8_000 });
  }

  async openReverseForward(options: {
    localHost: string;
    localPort: number;
    remotePort: number;
  }): Promise<OpenSshReverseForward> {
    const { localHost, localPort, remotePort } = options;
    if (!['127.0.0.1', '::1', 'localhost'].includes(localHost)
        || !Number.isInteger(localPort) || localPort < 1 || localPort > 65_535
        || !Number.isInteger(remotePort) || remotePort < 0 || remotePort > 65_535) {
      throw new Error('Invalid loopback reverse forwarding endpoint');
    }

    const directory = await this.runCommand('umask 077; mktemp -d /tmp/cindy-forward.XXXXXXXX');
    if (!remoteDirectory.test(directory)) throw new Error('Unexpected remote temporary directory');

    const socket = directory + '/forward';
    const destination = localHost === '::1' ? '[::1]' : localHost;
    const spec = socket + ':' + destination + ':' + localPort;
    let relay: ChildProcessWithoutNullStreams | undefined;
    let closing: Promise<void> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const close = () => closing ??= (async () => {
      clearInterval(heartbeat);
      if (relay) {
        relay.stdin.end();
        await this.signal(relay, 'TERM').catch(() => {});
        relay.kill();
      }
      await this.control('cancel', spec).catch(() => {});
      await this.runCommand('rm -f ' + socket + ' && rmdir ' + directory).catch(() => {});
    })();

    try {
      await this.control('forward', spec);
      relay = await this.exec('exec python3 -c ' + shellArgument(openSshReverseRelay) + ' ' + socket + ' ' + remotePort, { timeoutMs: 8_000 });
      const exited = new Promise<void>((resolve) => relay?.once('close', () => resolve()));
      const boundPort = await waitForRelay(relay);
      // A half-open SSH session may never deliver EOF. Stop its remote listener
      // within 30s of losing these heartbeats, even if the old sshd stays alive.
      heartbeat = setInterval(() => {
        if (relay && !relay.stdin.destroyed && !relay.stdin.writableNeedDrain) relay.stdin.write('.');
      }, 5_000);
      heartbeat.unref();
      const closed = exited.then(close);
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
    await Promise.allSettled([...this.commands.keys()].map(async (child) => {
      try { await this.signal(child, 'TERM'); }
      finally { child.kill(); }
    }));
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
