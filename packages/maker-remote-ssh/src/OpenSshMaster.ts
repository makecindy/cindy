import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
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
const remoteCommand = [
  'IFS= read -r command',
  'command=$(printf %s "$command" | base64 --decode)',
  "printf '\\001'",
  'exec "${SHELL:-/bin/sh}" -c "$command"',
].join(' && ');

/** An application-owned session for an alias already trusted by system OpenSSH. */
export class OpenSshMaster {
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
    if (options?.pty) throw new Error('OpenSSH remote PTY is unavailable');
    const environment = Object.entries(options?.env ?? {}).map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error('Invalid remote environment variable');
      return 'export ' + name + '=' + shellArgument(value) + ';';
    }).join(' ');
    const payload = environment + ' ' + command;
    const child = spawn(ssh, [
      ...this.muxOptions(), '-T', '-o', 'ClearAllForwardings=yes', this.alias, remoteCommand,
    ], { stdio: 'pipe' });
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
        if (ready[0] !== 1) {
          fail(new Error('OpenSSH exec returned an invalid readiness response'));
          return;
        }
        settled = true;
        cleanup();
        // Leave command bytes buffered until the caller installs its listeners.
        child.stdout.pause();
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

  private async runCommand(command: string): Promise<string> {
    const deadline = Date.now() + 8_000;
    const child = await this.exec(command, { timeoutMs: 8_000 });
    child.stdin.on('error', () => {});
    child.stderr.resume();
    return new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => child.kill(), Math.max(0, deadline - Date.now()));
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.length > 4096) child.kill();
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
    const close = () => closing ??= (async () => {
      relay?.stdin.end();
      relay?.kill();
      await this.control('cancel', spec).catch(() => {});
      await this.runCommand('rm -f ' + socket + ' && rmdir ' + directory).catch(() => {});
    })();

    try {
      await this.control('forward', spec);
      relay = await this.exec('exec python3 -c ' + shellArgument(openSshReverseRelay) + ' ' + socket + ' ' + remotePort, { timeoutMs: 8_000 });
      const exited = new Promise<void>((resolve) => relay?.once('close', () => resolve()));
      const boundPort = await waitForRelay(relay);
      const closed = exited.then(close);
      return { remotePort: boundPort, close, closed };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async close(): Promise<void> {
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
