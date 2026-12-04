import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseRemoteCredentialRequest } from '@cindy/device-link';
import { credentialVerificationArguments } from '../../../desktop/src/main/remote-desktop/credentialSigning.js';

const execFileAsync = promisify(execFile);

export type RemoteCredentialLockState = 'unlocked' | 'locked' | 'unavailable';

export interface RemoteCredentialIdentity {
  realm: 'global' | 'cn';
  membership: string;
  authDevice: string;
  /** Optional short-lived bearer token when the helper requires refresh. */
  token?: string;
}

/**
 * Electron-free host authentication & auto-unlock provider for the independent
 * Cindy Remote Daemon.
 *
 * Security invariants:
 * - Never receives, stores, or logs OS passwords in JS/Node.
 * - `authenticationSession(peer)` is trusted host state sourced from the native
 *   credential helper, never a controller-supplied flag.
 * - Any native error collapses to a canonical `CREDENTIAL_*` code.
 * - Polling runs ONLY while at least one peer holds an active credential session
 *   (aligned with PR #15021: zero idle 1s wakeups).
 */
export interface RemoteCredentialProvider {
  authenticationSession(peer: string): string | null;
  readLockState(): Promise<RemoteCredentialLockState>;
  prepare(): Promise<string>;
  handleCredentialRequest(
    peer: string,
    value: unknown,
    execute: (body: unknown) => Promise<unknown>,
  ): Promise<unknown>;
  closePeer(peer: string): Promise<void>;
  closeAll(): Promise<void>;
  hasActiveAuthSessions(): boolean;
  /** Timestamp (ms) of the most recent successful unlock/command handoff, for post-unlock capture settle. */
  getLastUnlockedAt?(): number | null;
  dispose(): void;
}

import { resolveNativeInputBinary } from '../platform/nativeInputBridge.js';

export interface NativeRemoteCredentialProviderOptions {
  /** Independent daemon state directory (e.g. `<daemonRoot>/state`). */
  stateDir: string;
  /** Explicit native macOS `cindy-macos-remote-credentials` binary or Linux script path. */
  binaryPath?: string;
  /** Required signing certificate SHA-1 fingerprint to verify on macOS before spawning (fail-closed unless `allowUnsignedForTest`). */
  signingIdentity?: string;
  /** Explicit opt-out for unit tests running against a local mock credential helper on macOS. */
  allowUnsignedForTest?: boolean;
  /** Active account identity (realm + membership + authDevice). Never persisted as a secret. */
  currentIdentity?: () => RemoteCredentialIdentity | null;
  /** Optional read-only OS lock-state probe override. */
  readLockState?: () => Promise<RemoteCredentialLockState>;
  /** Called whenever cached authentication sessions are invalidated or dropped. */
  onInvalidated?: () => void;
  now?: () => number;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const VALID_CREDENTIAL_ERROR = /^CREDENTIAL_[A-Z_]+$/;
const VALID_DESKTOP_ERROR = /^[A-Z][A-Z0-9_]{1,100}$/;
const STATUS_POLL_INTERVAL_MS = 1000;
const STATUS_VALIDITY_MS = 2500;

function sanitizeCredentialError(code: unknown): string {
  return typeof code === 'string' && VALID_CREDENTIAL_ERROR.test(code)
    ? code
    : 'CREDENTIAL_UNAVAILABLE';
}

function resolveDefaultCredentialHelper(stateDir: string, explicitPath?: string): {
  file: string;
  args: string[];
  verifyMacBinary?: string;
} {
  const identityDir = path.join(stateDir, 'credential-identity');
  if (process.platform === 'linux') {
    const script =
      explicitPath?.trim() ||
      process.env.CINDY_REMOTE_DAEMON_LINUX_CREDENTIAL_SCRIPT?.trim() ||
      path.resolve(stateDir, '../current/native/linux-credentials/main.py');
    return {
      file: '/usr/bin/python3',
      args: ['-I', '-B', '-u', script, '--serve', identityDir, String(process.pid), process.execPath],
    };
  }
  const binary =
    explicitPath?.trim() ||
    process.env.CINDY_REMOTE_DAEMON_CREDENTIAL_HELPER?.trim() ||
    path.resolve(stateDir, '../current/native/cindy-macos-remote-credentials');
  return {
    file: binary,
    args: [identityDir],
    verifyMacBinary: binary,
  };
}

/**
 * Pure-Node native credential host bridge for the independent Remote Daemon.
 * Mirrors Desktop's `RemoteCredentialHost` (including PR #15021 active-only
 * polling & interactive Keychain prompt drain) without importing `electron`.
 */
export class NativeRemoteCredentialProvider implements RemoteCredentialProvider {
  private readonly options: NativeRemoteCredentialProviderOptions;
  private readonly now: () => number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<void> | null = null;
  private pending = new Map<string, PendingCall>();
  private sessions: Record<string, string> = {};
  private validUntil = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling: Promise<void> | null = null;
  private authorizations = new Set<Promise<unknown>>();
  private epoch = 0;
  private configuredOwner = '';
  private configuredRealm: 'global' | 'cn' | null = null;
  private lastUnlockedAt: number | null = null;

  constructor(options: NativeRemoteCredentialProviderOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
  }

  authenticationSession(peer: string): string | null {
    return this.now() < this.validUntil ? (this.sessions[peer] ?? null) : null;
  }

  hasActiveAuthSessions(): boolean {
    if (this.authorizations.size > 0) return true;
    return this.now() < this.validUntil && Object.keys(this.sessions).length > 0;
  }

  getLastUnlockedAt(): number | null {
    return this.lastUnlockedAt;
  }

  isStatusPollingActive(): boolean {
    return this.pollTimer !== null;
  }

  async readLockState(): Promise<RemoteCredentialLockState> {
    if (this.options.readLockState) {
      return this.options.readLockState();
    }
    if (process.platform === 'linux') {
      try {
        const script =
          this.options.binaryPath?.trim() ||
          process.env.CINDY_REMOTE_DAEMON_LINUX_CREDENTIAL_SCRIPT?.trim() ||
          path.resolve(this.options.stateDir, '../current/native/linux-credentials/main.py');
        const { stdout } = await execFileAsync(
          '/usr/bin/python3',
          ['-I', '-B', '-u', script, '--lock-state'],
          { timeout: 6000, maxBuffer: 1024 },
        );
        const state = stdout.trim();
        return state === 'locked' || state === 'unlocked' ? state : 'unavailable';
      } catch {
        return 'unavailable';
      }
    }
    if (process.platform === 'darwin') {
      // Use the native Swift input helper `--lock-state` probe (never `/usr/bin/python3`,
      // which lacks PyObjC Quartz on stock macOS and triggers Xcode CLT popups).
      const inputBin = resolveNativeInputBinary('darwin');
      if (!inputBin) return 'unavailable';
      try {
        const { stdout } = await execFileAsync(inputBin, ['--lock-state'], {
          timeout: 3000,
          maxBuffer: 256,
        });
        const trimmed = stdout.trim();
        if (trimmed === 'locked' || trimmed === 'unlocked') return trimmed;
      } catch {
        /* fallback */
      }
      return 'unavailable';
    }
    return 'unavailable';
  }

  async prepare(): Promise<string> {
    const identity = this.options.currentIdentity?.();
    if (!identity) throw new Error('CREDENTIAL_INVALID_IDENTITY');
    const owner = JSON.stringify([identity.realm, identity.membership, identity.authDevice]);
    if (owner !== this.configuredOwner) {
      this.dispose();
      this.configuredOwner = owner;
    }
    this.configuredRealm = identity.realm;
    const args: Record<string, unknown> = {
      realm: identity.realm,
      membership: identity.membership,
      authDevice: identity.authDevice,
      ...(identity.token ? { token: identity.token } : {}),
    };
    const result = await this.authorizeCall('configure', args);
    if (typeof result !== 'string') throw new Error('CREDENTIAL_INVALID_IDENTITY');
    this.updatePolling();
    return result;
  }

  async handleCredentialRequest(
    peer: string,
    value: unknown,
    execute: (body: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    const request = parseRemoteCredentialRequest(value);
    if (request.kind === 'open') {
      return this.authorizeCall('begin', {
        peer,
        offer: request.offer,
        descriptor: request.descriptor ?? '',
      });
    }
    const received = (await this.call('receive', {
      peer,
      handle: request.handle,
      ciphertext: request.ciphertext,
    })) as Record<string, unknown>;
    await this.refresh(true);
    if (received.kind === 'closed') return { closed: true };
    if (received.kind === 'reply' && typeof received.ciphertext === 'string') {
      return { ciphertext: received.ciphertext };
    }
    if (
      received.kind !== 'command' ||
      received.authenticationSession !== this.authenticationSession(peer) ||
      typeof received.id !== 'string' ||
      typeof received.body !== 'string'
    ) {
      throw new Error('CREDENTIAL_INVALID_MESSAGE');
    }

    this.lastUnlockedAt = this.now();
    let body: unknown;
    let success = true;
    try {
      body = await execute(JSON.parse(received.body));
    } catch (error) {
      success = false;
      const message =
        error instanceof Error && VALID_DESKTOP_ERROR.test(error.message)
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

  async closePeer(peer: string): Promise<void> {
    this.epoch += 1;
    delete this.sessions[peer];
    this.updatePolling();
    if (this.child) {
      await this.call('close', { peer }).catch(() => {});
    }
  }

  async closeAll(): Promise<void> {
    this.epoch += 1;
    this.invalidate();
    if (this.child) {
      await this.call('closeAll').catch(() => {});
    }
  }

  dispose(): void {
    this.epoch += 1;
    this.configuredOwner = '';
    this.configuredRealm = null;
    this.invalidate();
    this.stopPolling();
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
    this.stopPolling();
    this.options.onInvalidated?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Active-only polling (PR #15021): keep the 1s status check alive ONLY while
   * at least one peer has an authenticated session. Zero wakeups when idle.
   */
  private updatePolling(): void {
    const hasSessions = Object.keys(this.sessions).length > 0;
    if (!hasSessions) {
      this.stopPolling();
      return;
    }
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      const epoch = this.epoch;
      void this.refresh().catch(() => {
        if (this.epoch === epoch) this.invalidate();
      });
    }, STATUS_POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  private async refresh(afterCommand = false): Promise<void> {
    if (this.authorizations.size > 0) return;
    if (this.polling) {
      await this.polling;
      if (!afterCommand || this.authorizations.size > 0) return;
    }
    const epoch = this.epoch;
    const refreshPromise = (async () => {
      const identity = this.options.currentIdentity?.();
      if (identity && this.configuredOwner) {
        const owner = JSON.stringify([identity.realm, identity.membership, identity.authDevice]);
        if (owner !== this.configuredOwner) {
          throw new Error('CREDENTIAL_INVALID_IDENTITY');
        }
        if (identity.token) {
          await this.call('updateToken', {
            realm: identity.realm,
            membership: identity.membership,
            token: identity.token,
          });
        }
      }
      const result = await this.call('status');
      if (epoch !== this.epoch) return;
      if (
        !result ||
        typeof result !== 'object' ||
        Object.values(result as Record<string, unknown>).some((v) => typeof v !== 'string')
      ) {
        throw new Error('CREDENTIAL_INVALID_MESSAGE');
      }
      this.sessions = result as Record<string, string>;
      this.validUntil = this.now() + STATUS_VALIDITY_MS;
      this.updatePolling();
    })();
    this.polling = refreshPromise;
    try {
      await refreshPromise;
    } finally {
      if (this.polling === refreshPromise) this.polling = null;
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

  private async start(): Promise<void> {
    if (this.child) return;
    if (this.starting) return this.starting;
    const epoch = this.epoch;
    const starting = (async () => {
      if (!this.configuredRealm) throw new Error('CREDENTIAL_INVALID_IDENTITY');
      if (process.platform === 'linux' && (await this.readLockState()) === 'unavailable') {
        throw new Error('CREDENTIAL_UNLOCK_UNAVAILABLE');
      }
      const cmd = resolveDefaultCredentialHelper(this.options.stateDir, this.options.binaryPath);
      await fs.access(cmd.file).catch(() => {
        throw new Error('CREDENTIAL_UNAVAILABLE');
      });
      if (process.platform === 'darwin' && cmd.verifyMacBinary) {
        if (!this.options.signingIdentity) {
          if (!this.options.allowUnsignedForTest) {
            throw new Error('CREDENTIAL_UNAVAILABLE');
          }
        } else {
          await execFileAsync(
            '/usr/bin/codesign',
            credentialVerificationArguments(cmd.verifyMacBinary, this.options.signingIdentity),
            { timeout: 15_000 },
          ).catch(() => {
            throw new Error('CREDENTIAL_UNAVAILABLE');
          });
        }
      }
      if (this.epoch !== epoch) throw new Error('CREDENTIAL_CANCELLED');

      const child = spawn(cmd.file, cmd.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      child.stdin.on('error', () => {
        if (this.child === child) this.dispose();
      });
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
            const parsed = JSON.parse(line) as { id: string; error?: string; result?: unknown };
            const pending = this.pending.get(parsed.id);
            if (!pending) continue;
            this.pending.delete(parsed.id);
            clearTimeout(pending.timer);
            if (parsed.error) {
              pending.reject(new Error(sanitizeCredentialError(parsed.error)));
            } else {
              pending.resolve(parsed.result);
            }
          } catch {
            this.dispose();
            return;
          }
        }
      });
      child.stderr.resume();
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

  private async call(
    method: string,
    args: Record<string, unknown> = {},
    timeoutMs = 35_000,
  ): Promise<unknown> {
    if (process.platform !== 'darwin' && process.platform !== 'linux') {
      throw new Error('CREDENTIAL_UNAVAILABLE');
    }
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
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, method, ...args })}\n`, (err) => {
        if (err && this.child === child) this.dispose();
      });
    });
  }
}
