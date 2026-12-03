import { app } from 'electron';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseRemoteCredentialRequest } from '@cindy/device-link';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import {
  credentialSigningIdentity,
  credentialSigningArguments,
  credentialVerificationArguments,
} from './credentialSigning';
import { createLogger } from '../logger';
import { linuxCredentialCommand, readLinuxUnlockState } from './linuxCredentials';

const exec = promisify(execFile);
const diagnostic = createLogger('remote-credentials');
const binaryName = 'cindy-macos-remote-credentials';
const resourceBundle = 'CindyRemoteCredentials_CindyRemoteCredentials.bundle';
let build: Promise<string> | undefined;
async function resolveBinary(): Promise<string> {
  if (app.isPackaged) return path.join(process.resourcesPath, 'tools/remote-desktop', binaryName);
  if (build) return build;
  build = (async () => {
    const receipt = await fs
      .readFile(path.join(app.getAppPath(), 'resources/personal-native.json'), 'utf8')
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return '{}';
      });
    const signingIdentity = credentialSigningIdentity(
      process.env.CINDY_REMOTE_CREDENTIALS_SIGNING_IDENTITY,
    );
    if (JSON.parse(receipt).capabilities?.remoteCredentials === true) {
      const directory = path.join(process.resourcesPath, 'tools', 'remote-desktop');
      const binary = path.join(directory, binaryName);
      await fs.access(path.join(directory, resourceBundle));
      await exec('/usr/bin/codesign', credentialVerificationArguments(binary, signingIdentity), { timeout: 15_000 });
      return binary;
    }
    const root = path.resolve(app.getAppPath(), '../../packages/remote-credentials-native');
    const hash = createHash('sha256')
      .update(process.execPath)
      .update(process.arch)
      .update('credential-host-signed-v2-resources')
      .update(signingIdentity);
    async function digest(directory: string): Promise<void> {
      for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const file = path.join(directory, entry.name);
        hash.update(path.relative(root, file));
        if (entry.isDirectory()) await digest(file);
        else hash.update(await fs.readFile(file));
      }
    }
    await digest(path.join(root, 'Sources'));
    for (const file of ['Package.swift', 'Package.resolved'])
      hash.update(await fs.readFile(path.join(root, file)));
    const cache = path.join(app.getPath('userData'), 'remote-desktop/native-credentials');
    const directory = path.join(cache, hash.digest('hex'));
    const binary = path.join(directory, binaryName);
    try {
      await fs.access(binary);
      await fs.access(path.join(directory, resourceBundle));
      await exec('/usr/bin/codesign', credentialVerificationArguments(binary, signingIdentity), { timeout: 15_000 });
      return binary;
    } catch {
      /* Build and sign this exact native source; never run an ad-hoc cache. */
    }
    await fs.mkdir(directory, { recursive: true });
    const source = await fs.mkdtemp(path.join(directory, 'compile-'));
    try {
      for (const file of ['Package.swift', 'Package.resolved', 'Sources', 'Tests']) {
        await fs.cp(path.join(root, file), path.join(source, file), { recursive: true });
      }
      const main = path.join(source, 'Sources/CredentialHost/main.swift');
      await fs.writeFile(
        main,
        (await fs.readFile(main, 'utf8')).replace(
          '"CREDENTIAL_HOST_DEVELOPMENT_EXECUTABLE"',
          JSON.stringify(Buffer.from(process.execPath).toString('base64')),
        ),
      );
      const temporary = `${binary}.${process.pid}.tmp`;
      // Keep dependency checkouts and compiler modules across source revisions. Hold the
      // lock through the copy so another process cannot replace this build's product.
      await withCrossProcessLock(path.join(cache, 'swiftpm.lock'), { label: 'credential build', waitMs: 0 }, async ({ held }) => {
        const scratch = held ? path.join(cache, 'swiftpm', process.arch) : path.join(source, '.build');
        const args = ['build', '--package-path', source, '--scratch-path', scratch, '-c', 'release'];
        await exec('swift', [...args, '--disable-automatic-resolution', '--product', binaryName,
          '-Xswiftc', '-DDESKTOP_INPUT_DEVELOPMENT'], { timeout: 240_000, maxBuffer: 1024 * 1024 });
        const location = await exec('swift', [...args, '--show-bin-path'], { timeout: 15_000 });
        const output = location.stdout.trim();
        await fs.copyFile(path.join(output, binaryName), temporary);
        await fs.cp(path.join(output, resourceBundle), path.join(directory, resourceBundle), { recursive: true });
      });
      await fs.chmod(temporary, 0o755);
      await exec('/usr/bin/codesign', credentialSigningArguments(signingIdentity, temporary));
      await exec('/usr/bin/codesign', credentialVerificationArguments(temporary, signingIdentity));
      await fs.rename(temporary, binary);
      return binary;
    } finally {
      await fs.rm(source, { recursive: true, force: true });
    }
  })().finally(() => {
    build = undefined;
  });
  return build;
}

type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
/** Stdio is authenticated in native code. This class never receives a password. */
export class RemoteCredentialHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<void> | null = null;
  private pending = new Map<string, Pending>();
  private sessions: Record<string, string> = {};
  private validUntil = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling: Promise<void> | null = null;
  private authorizations = new Set<Promise<unknown>>();
  private epoch = 0;
  private configuredOwner = '';
  private configuredRealm: 'global' | 'cn' | null = null;
  currentIdentity:
    | (() => {
        realm: 'global' | 'cn';
        membership: string;
        authDevice: string;
      } | null)
    | undefined;
  onInvalidated: (() => void) | undefined;

  /** Dedicated controller instances use the same signed pipe, never the host singleton. */
  async viewerCall(
    realm: 'global' | 'cn',
    method: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (
      !/^viewer(?:Settings|Configure|Begin|Accept|Receive|Password|AuthenticationStatus|Forget|Biometric|End|Reset)$/.test(
        method,
      )
    )
      throw new Error('CREDENTIAL_INVALID_MESSAGE');
    this.configuredRealm = realm;
    return this.call(
      method,
      args,
      ['viewerPassword', 'viewerBiometric'].includes(method) ? 120_000 : 50_000,
    );
  }

  authenticationSession(peer: string): string | null {
    return performance.now() < this.validUntil ? (this.sessions[peer] ?? null) : null;
  }
  async resetViewer(realm: 'global' | 'cn'): Promise<void> {
    if (this.child) await this.viewerCall(realm, 'viewerReset');
  }
  async configure(
    realm: 'global' | 'cn',
    membership: string,
    authDevice: string,
    token = '',
  ): Promise<string> {
    const owner = JSON.stringify([realm, membership, authDevice]);
    if (owner !== this.configuredOwner) {
      this.dispose();
      this.configuredOwner = owner;
    }
    this.configuredRealm = realm;
    const result = await this.authorizeCall('configure', { realm, membership, authDevice, token });
    if (typeof result !== 'string') throw new Error('CREDENTIAL_INVALID_IDENTITY');
    return result;
  }
  async relayHeaders(): Promise<Record<string, string>> {
    const result = await this.call('relayHeaders');
    if (
      !result ||
      typeof result !== 'object' ||
      Object.values(result).some((v) => typeof v !== 'string')
    )
      throw new Error('CREDENTIAL_INVALID_IDENTITY');
    return result as Record<string, string>;
  }

  async request(
    peer: string,
    value: unknown,
    execute: (body: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    const request = parseRemoteCredentialRequest(value);
    if (request.kind === 'open')
      return this.authorizeCall('begin', {
        peer,
        offer: request.offer,
        descriptor: request.descriptor ?? '',
      });
    const received = (await this.call('receive', {
      peer,
      handle: request.handle,
      ciphertext: request.ciphertext,
    })) as Record<string, unknown>;
    await this.refresh(true);
    if (received.kind === 'closed') return { closed: true };
    if (received.kind === 'reply' && typeof received.ciphertext === 'string')
      return { ciphertext: received.ciphertext };
    if (
      received.kind !== 'command' ||
      typeof received.authenticationSession !== 'string' ||
      received.authenticationSession !== this.authenticationSession(peer) ||
      typeof received.id !== 'string' ||
      typeof received.body !== 'string'
    )
      throw new Error('CREDENTIAL_INVALID_MESSAGE');
    let body: unknown,
      success = true;
    try {
      body = await execute(JSON.parse(received.body));
    } catch (error) {
      success = false;
      // Ordinary desktop error codes only. Raw native/OS errors never cross.
      const message =
        error instanceof Error && /^[A-Z][A-Z0-9_]{1,100}$/.test(error.message)
          ? error.message
          : 'DESKTOP_UNAVAILABLE';
      body = { error: message };
    }
    const ciphertext = await this.call('response', {
      peer,
      handle: request.handle,
      requestId: received.id,
      body: JSON.stringify(body ?? null),
      success,
    });
    if (typeof ciphertext !== 'string') throw new Error('CREDENTIAL_INVALID_MESSAGE');
    return { ciphertext };
  }
  async close(peer: string): Promise<void> {
    this.epoch += 1;
    delete this.sessions[peer];
    this.updatePolling();
    if (this.child) await this.call('close', { peer });
  }
  async closeAll(): Promise<void> {
    this.epoch += 1;
    this.invalidate();
    if (this.child) await this.call('closeAll');
  }
  dispose(): void {
    this.epoch += 1;
    this.configuredOwner = '';
    this.configuredRealm = null;
    this.invalidate();
    this.starting = null;
    this.polling = null;
    this.authorizations.clear();
    const child = this.child;
    this.child = null;
    child?.kill();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('CREDENTIAL_UNAVAILABLE'));
    }
    this.pending.clear();
  }
  private invalidate(): void {
    this.validUntil = 0;
    this.sessions = {};
    this.updatePolling();
    this.onInvalidated?.();
  }
  private updatePolling(): void {
    if (!Object.keys(this.sessions).length) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    } else if (!this.timer) {
      this.timer = setInterval(() => {
        const epoch = this.epoch;
        void this.refresh().catch(() => {
          if (this.epoch === epoch) this.invalidate();
        });
      }, 1000);
    }
  }
  private async refresh(afterCommand = false): Promise<void> {
    const epoch = this.epoch;
    // Security.framework can block the helper while macOS asks for Keychain
    // approval. Never queue a shorter-lived poll behind that system dialog.
    while (this.authorizations.size || this.polling) {
      if (!afterCommand) return;
      await Promise.allSettled([...this.authorizations, this.polling]);
      if (this.epoch !== epoch) throw new Error('CREDENTIAL_CANCELLED');
    }
    const refresh = (async () => {
      if (this.currentIdentity) {
        const identity = this.currentIdentity();
        if (!identity || JSON.stringify([identity.realm, identity.membership, identity.authDevice]) !== this.configuredOwner)
          throw new Error('CREDENTIAL_INVALID_IDENTITY');
      }
      const result = await this.call('status');
      if (epoch !== this.epoch) return;
      if (
        !result ||
        typeof result !== 'object' ||
        Object.values(result).some((v) => typeof v !== 'string')
      )
        throw new Error('CREDENTIAL_INVALID_MESSAGE');
      this.sessions = result as Record<string, string>;
      this.validUntil = performance.now() + 2500;
      this.updatePolling();
    })();
    this.polling = refresh;
    try {
      await refresh;
    } finally {
      if (this.polling === refresh) this.polling = null;
    }
  }
  private async start(): Promise<void> {
    if (this.child) return;
    if (this.starting) return this.starting;
    const epoch = this.epoch;
    const starting = (async () => {
      const realm = this.configuredRealm;
      if (!realm) throw new Error('CREDENTIAL_INVALID_IDENTITY');
      const directory = path.join(app.getPath('userData'), 'remote-desktop/credential-identity');
      if (process.platform === 'linux' && (await readLinuxUnlockState()) === 'unavailable')
        throw new Error('CREDENTIAL_UNLOCK_UNAVAILABLE');
      const command =
        process.platform === 'linux'
          ? linuxCredentialCommand(directory)
          : { file: await resolveBinary(), args: [directory] };
      if (this.epoch !== epoch) throw new Error('CREDENTIAL_CANCELLED');
      const child = spawn(command.file, command.args, { stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = child;
      let buffer = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (this.child !== child) return;
        buffer += chunk;
        if (buffer.length > 48 * 1024 * 1024) {
          this.dispose();
          return;
        }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            const value = JSON.parse(line) as { id: string; error?: string; result?: unknown };
            const pending = this.pending.get(value.id);
            if (!pending) continue;
            this.pending.delete(value.id);
            clearTimeout(pending.timer);
            if (value.error)
              pending.reject(
                new Error(
                  /^CREDENTIAL_[A-Z_]+$/.test(value.error) ? value.error : 'CREDENTIAL_UNAVAILABLE',
                ),
              );
            else pending.resolve(value.result);
          } catch {
            this.dispose();
            return;
          }
        }
      });
      child.stderr.resume(); // Never forward native diagnostics into app logs.
      child.on('error', () => {
        if (this.child === child) this.dispose();
      });
      child.on('exit', () => {
        if (this.child === child) this.dispose();
      });
    })();
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }
  private async authorizeCall(
    method: 'configure' | 'begin',
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const epoch = this.epoch;
    const authorization = (async () => {
      await this.polling;
      if (epoch !== this.epoch) throw new Error('CREDENTIAL_CANCELLED');
      return this.call(method, args, 50_000);
    })();
    this.authorizations.add(authorization);
    try {
      return await authorization;
    } finally {
      this.authorizations.delete(authorization);
    }
  }
  private async call(
    method: string,
    args: Record<string, unknown> = {},
    timeout = 35_000,
  ): Promise<unknown> {
    if (process.platform !== 'darwin' && process.platform !== 'linux')
      throw new Error('CREDENTIAL_UNAVAILABLE');
    const epoch = this.epoch;
    await this.start();
    const child = this.child;
    if (epoch !== this.epoch) throw new Error('CREDENTIAL_CANCELLED');
    if (!child || this.pending.size >= 128) throw new Error('CREDENTIAL_UNAVAILABLE');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.dispose();
        reject(new Error('CREDENTIAL_UNAVAILABLE'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, method, ...args }) + '\n', (error) => {
        if (error && this.child === child) this.dispose();
      });
    })
      .then(
        (result) => {
          if (['configure', 'begin', 'receive'].includes(method))
            diagnostic.debug(`${method}: completed`);
          return result;
        },
        (error) => {
          // Temporary development diagnosis: fixed operation/code only, no payload,
          // password, identity descriptor, account, device ID or raw OS error text.
          const code =
            error instanceof Error && /^CREDENTIAL_[A-Z_]+$/.test(error.message)
              ? error.message
              : 'CREDENTIAL_UNAVAILABLE';
          diagnostic.debug(`${method}: ${code}`);
          throw error;
        },
      );
  }
}

export const remoteCredentialHost = new RemoteCredentialHost();
