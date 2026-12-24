import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Client, ConnectConfig, ClientChannel, TcpConnectionDetails } from 'ssh2';
import { loadSsh2 } from './loadSsh2.js';

import type { AuthFailureDetail, HostConfig, HostSnapshot, RemoteStatus } from './types.js';
import { resolveAuth, type AgentAuthOutcome, type ResolvedAuth } from './credentials.js';
import type { AgentUnavailableReason } from './sshAuthentication.js';
import { type HostKeyStore, hostKeyFingerprint, hostKeyId, decideHostKey } from './hostKeys.js';
import { dialTimeoutError } from './dialTimeout.js';

export interface RemoteHostDeps {
  logger: {
    debug(msg: string, ctx?: Record<string, unknown>): void;
    info(msg: string, ctx?: Record<string, unknown>): void;
    warn(msg: string, ctx?: Record<string, unknown>): void;
    error(msg: string, ctx?: Record<string, unknown>): void;
  };
  hostKeys?: HostKeyStore;
  captureDialAdmission?: () => () => void;
  requestPassphrase?: (config: HostConfig, signal: AbortSignal) => Promise<string | null>;
  captureReconnectTarget?: (config: HostConfig) => Promise<() => void>;
  formatHostKeyError?: (details: HostKeyErrorDetails) => string;
  formatAgentUnavailableError?: (reason?: AgentUnavailableReason) => string;
}

function agentUnavailableError(
  cause: Error,
  format?: RemoteHostDeps['formatAgentUnavailableError'],
  reason?: AgentUnavailableReason,
): Error {
  const defaultMessage = reason === 'environment-unset'
    ? 'The environment variable referenced by IdentityAgent is not set for Cindy. Set it or correct IdentityAgent in your SSH config.'
    : reason === 'endpoint-empty'
      ? 'IdentityAgent resolves to an empty endpoint. Correct IdentityAgent in your SSH config.'
      : reason === 'endpoint-unavailable'
        ? 'The SSH key agent endpoint configured by IdentityAgent is unavailable. Check that endpoint and its agent; the default ssh-agent may use a different endpoint.'
        : 'The local SSH key agent (ssh-agent) is unavailable. Check that it is running and that ssh-add -l lists the required key, then retry. See Manage keys for troubleshooting.';
  const message = format?.(reason) ?? defaultMessage;
  return Object.assign(new Error(message), {
    code: 'SSH_AGENT_UNAVAILABLE',
    agentUnavailableReason: reason,
    cause,
  });
}

export interface HostKeyErrorDetails {
  kind: 'missing' | 'read' | 'write' | 'mismatch';
  host: string;
  filePath?: string;
  fingerprint?: string;
  reason?: string;
}

const READY_TIMEOUT_MS = 20_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const KEEPALIVE_COUNT_MAX = 3;
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY_MS = 1_000;

type HostKeyCandidate = { key: string; expected: string | null; fingerprint: string };

export interface ConnectOpts {
  allowFirstTrust?: boolean;
  signal?: AbortSignal;
  confirmHostKey?: (candidate: HostKeyCandidate, isCurrent: () => boolean, signal: AbortSignal) => Promise<boolean>;
}

function unverifiedHostError(): Error {
  return Object.assign(new Error('[SSH_HOST_UNVERIFIED]'), { code: 'SSH_HOST_UNVERIFIED' });
}

function cancelledError(): Error {
  return new Error('SSH connection attempt cancelled');
}

export type StatusListener = (snapshot: HostSnapshot, hostKeyRejection?: Error) => void;

export interface ExecOpts {
  input?: string | Buffer;
  timeoutMs?: number;
  env?: Record<string, string>;
  label?: string;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  beforeDispatch?(): void;
  beforeInput?(): void;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  truncated?: boolean;
}

export interface ExecStreamOpts {
  pty?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  beforeDispatch?(): void;
}

export const DEFAULT_REMOTE_FORWARD_PORT_BASE = 17893;
const REMOTE_FORWARD_PORT_SCAN_SPAN = 8;

export interface RemoteForwardSpec {
  localHost: string;
  localPort: number;
  preferredRemotePort?: number;
  exactRemotePort?: boolean;
  admission?: { assertCurrent(): void; signal: AbortSignal };
  onRearmed?: (remotePort: number) => void;
}

export interface RemoteForward {
  readonly remotePort: number;
  close(): Promise<void>;
}

interface ForwardRecord {
  spec: RemoteForwardSpec;
  remotePort: number;
  armed: boolean;
  arming?: Promise<void>;
  refCount: number;
  lastLocalErrorAt: number;
  localErrorCount: number;
  lastLocalErrorLoggedCount: number;
}

class StaleForwardArmError extends Error {}

function forwardKey(spec: Pick<RemoteForwardSpec, 'localHost' | 'localPort'>): string {
  return `${spec.localHost}:${spec.localPort}`;
}

export interface ExecStreamHandle {
  write(data: string | Buffer): boolean;
  end(data?: string | Buffer): void;
  onStdout(cb: (chunk: string) => void): () => void;
  onStdoutBytes(cb: (chunk: Buffer) => void): () => void;
  onStderr(cb: (chunk: string) => void): () => void;
  onDrain(cb: () => void): () => void;
  onClose(cb: (info: { code: number | null; signal: string | null }) => void): () => void;
  onError(cb: (err: Error) => void): () => void;
  pause?(): void;
  resume?(): void;
  kill(signal?: string): void;
}

function errnoFields(err: unknown): { code?: string; address?: string } {
  for (let current: unknown = err, depth = 0; current && typeof current === 'object' && depth < 3; depth += 1) {
    const row = current as { code?: unknown; address?: unknown; cause?: unknown };
    if (typeof row.code === 'string') {
      return { code: row.code, ...(typeof row.address === 'string' ? { address: row.address } : {}) };
    }
    current = row.cause;
  }
  return {};
}

function isPrivateLanAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (/^(10\.|192\.168\.|169\.254\.)/.test(address)) return true;
  const second = /^172\.(\d+)\./.exec(address);
  if (second && Number(second[1]) >= 16 && Number(second[1]) <= 31) return true;
  return /^(fe80|fc|fd)/i.test(address);
}

export function connectFailureHint(err: unknown): { hint?: string } {
  const { code, address } = errnoFields(err);
  if ((code === 'EHOSTUNREACH' || code === 'ENETUNREACH') && process.platform === 'darwin'
    && (address === undefined || isPrivateLanAddress(address))) {
    return { hint: 'lan-unreachable: host asleep/offline, or macOS Local Network permission denied for this app' };
  }
  return {};
}

export function isAuthFailure(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('all configured authentication') ||
    lower.includes('authentication failed') ||
    lower.includes('auth failed') ||
    lower.includes('permission denied') ||
    lower.includes('no matching authentication') ||
    lower.includes('has no key the remote accepts') ||
    lower.includes('was rejected by the remote')
  );
}

export function describeIdentityPath(identityPath: string, homeDir: string = os.homedir()): string {
  const trimmed = identityPath.trim();
  if (!trimmed) return '';
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return trimmed;
  const home = homeDir.trim();
  if (home) {
    const rel = path.relative(home, trimmed);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return `~/${rel.split(path.sep).join('/')}`;
    }
  }
  return path.basename(trimmed);
}

function pinnedIdentityFilesFor(cfg: HostConfig, explicit?: readonly string[]): string[] {
  if (explicit) return [...explicit];
  if (cfg.authMethod === 'agent') {
    if ((cfg.sshAuthentication?.allowedAgentFingerprints?.length ?? 0) > 0) {
      return [...(cfg.sshAuthentication?.configuredIdentityFiles ?? [])];
    }
    return cfg.identityFile ? [cfg.identityFile] : [];
  }
  return cfg.identityFile ? [cfg.identityFile] : [];
}

function describeIdentityFiles(files: readonly string[], homeDir?: string): string[] {
  const raws: string[] = [];
  for (const raw of files) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed && !raws.includes(trimmed)) raws.push(trimmed);
  }
  const labels = raws.map((raw) => describeIdentityPath(raw, homeDir));
  return labels
    .map((label, index) => {
      if (labels.indexOf(label) === labels.lastIndexOf(label)) return label;
      const parent = path.basename(path.dirname(raws[index]!));
      return parent && parent !== '.' ? `${parent}/${label}` : label;
    })
    .filter((label) => label.length > 0);
}

export interface AuthFailureHintOptions {
  cause?: string;
  pinnedIdentityFiles?: readonly string[];
  agentOutcome?: AgentAuthOutcome | null;
  homeDir?: string;
}

export function authFailureDetail(
  cfg: HostConfig,
  options: AuthFailureHintOptions = {},
): AuthFailureDetail {
  const portArg = cfg.port && cfg.port !== 22 ? `-p ${cfg.port} ` : '';
  const who = `${cfg.user}@${cfg.hostname}`;
  const cause = options.cause?.trim();
  const pinnedFiles = pinnedIdentityFilesFor(cfg, options.pinnedIdentityFiles);
  const base = {
    user: cfg.user,
    hostname: cfg.hostname,
    identities: describeIdentityFiles(pinnedFiles, options.homeDir),
    ...(cause ? { cause } : {}),
  };
  if (cfg.authMethod === 'agent') {
    const pinned = pinnedFiles.length > 0
      || (cfg.sshAuthentication?.allowedAgentFingerprints?.length ?? 0) > 0;
    if (!pinned) {
      return { kind: 'agent-unpinned', ...base, command: `ssh-copy-id ${portArg}${who}` };
    }
    const outcome = options.agentOutcome;
    if (outcome?.offeredCount === 0) return { kind: 'agent-not-loaded', ...base };
    if (outcome && outcome.signFailureCount > 0 && outcome.signedCount === 0) {
      return { kind: 'agent-sign-failed', ...base };
    }
    if (outcome && outcome.signedCount > 0 && outcome.signFailureCount === 0) {
      return { kind: 'agent-signed-not-accepted', ...base };
    }
    return { kind: 'agent-pinned', ...base };
  }
  if (cfg.authMethod === 'key') {
    return { kind: 'key-rejected', ...base, command: `ssh-copy-id ${portArg}-i <public-key-file> ${who}` };
  }
  return { kind: 'generic', ...base };
}

export function formatAuthFailureHint(detail: AuthFailureDetail): string {
  const who = `${detail.user}@${detail.hostname}`;
  const identities = detail.identities.join(', ');
  const identitySet = identities ? ` (IdentityFile: ${identities})` : '';
  const withCause = (text: string): string => {
    const cause = detail.cause?.trim();
    if (!cause || text.toLowerCase().includes(cause.toLowerCase())) return text;
    return `${text} (ssh: ${cause})`;
  };
  switch (detail.kind) {
    case 'agent-not-loaded':
      return withCause(
        `Authentication failed for ${who}: none of the configured identities${identitySet} is currently loaded in ssh-agent, so no key was offered. `
          + 'Load it with `ssh-add`, or re-add this host with the identity that is loaded.',
      );
    case 'agent-sign-failed':
      return withCause(
        `Authentication failed for ${who}: ssh-agent could not sign with the configured identity${identitySet} (agent locked, hardware-key confirmation refused, or signer error). `
          + 'Unlock the agent or retry the key confirmation, then try again.',
      );
    case 'agent-signed-not-accepted':
      return withCause(
        `Authentication failed for ${who}: the remote was willing to accept a key from the configured identity set${identitySet} and ssh-agent signed with it, but authentication still did not complete. `
          + 'The server may require an additional authentication method or may have rejected the signature; check the server\'s sshd log.',
      );
    case 'agent-pinned':
      return withCause(
        `Authentication failed for ${who} with the configured identity set${identitySet}. `
          + 'Verify that identity\'s public key is installed on the remote, re-add this host with the right identity, or load the matching key with `ssh-add` if it is not in the agent.',
      );
    case 'agent-unpinned':
      return withCause(`SSH agent has no key the remote accepts. Run \`${detail.command ?? `ssh-copy-id ${who}`}\` from your terminal to install your pubkey, or re-add this host with "Identity file" auth.`);
    case 'key-rejected': {
      const which = identities ? `The configured identity file (${identities})` : 'The configured identity file';
      return withCause(`${which} was rejected by the remote. Verify it is the right key for ${who}, or run \`${detail.command ?? `ssh-copy-id -i <public-key-file> ${who}`}\` with its matching public key.`);
    }
    default:
      return withCause(`Authentication failed connecting as ${who}.`);
  }
}

export function authFailureHint(cfg: HostConfig, options: AuthFailureHintOptions = {}): string {
  return formatAuthFailureHint(authFailureDetail(cfg, options));
}

function wrapChannel(channel: ClientChannel): ExecStreamHandle {
  const stdoutListeners = new Set<(s: string) => void>();
  const stdoutBytesListeners = new Set<(b: Buffer) => void>();
  const stderrListeners = new Set<(s: string) => void>();
  const drainListeners = new Set<() => void>();
  const closeListeners = new Set<(i: { code: number | null; signal: string | null }) => void>();
  const errorListeners = new Set<(e: Error) => void>();
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');

  channel.on('data', (chunk: Buffer) => {
    if (stdoutBytesListeners.size > 0) {
      for (const cb of stdoutBytesListeners) cb(chunk);
    }
    if (stdoutListeners.size > 0) {
      const s = stdoutDecoder.write(chunk);
      if (s.length > 0) {
        for (const cb of stdoutListeners) cb(s);
      }
    }
  });
  channel.stderr.on('data', (chunk: Buffer) => {
    const s = stderrDecoder.write(chunk);
    if (s.length > 0) {
      for (const cb of stderrListeners) cb(s);
    }
  });
  channel.on('close', (code: number | null, signal: string | null) => {
    const tail = stdoutDecoder.end();
    if (tail.length > 0) {
      for (const cb of stdoutListeners) cb(tail);
    }
    const tailErr = stderrDecoder.end();
    if (tailErr.length > 0) {
      for (const cb of stderrListeners) cb(tailErr);
    }
    for (const cb of closeListeners) cb({ code, signal });
  });
  channel.on('error', (err: Error) => {
    for (const cb of errorListeners) cb(err);
  });
  channel.on('drain', () => {
    for (const cb of drainListeners) cb();
  });

  return {
    write: (data): boolean => channel.write(data),
    end: (data) => { if (data != null) channel.end(data); else channel.end(); },
    onStdout: (cb) => { stdoutListeners.add(cb); return () => { stdoutListeners.delete(cb); }; },
    onStdoutBytes: (cb) => { stdoutBytesListeners.add(cb); return () => { stdoutBytesListeners.delete(cb); }; },
    onStderr: (cb) => { stderrListeners.add(cb); return () => { stderrListeners.delete(cb); }; },
    onDrain: (cb) => { drainListeners.add(cb); return () => { drainListeners.delete(cb); }; },
    onClose: (cb) => { closeListeners.add(cb); return () => { closeListeners.delete(cb); }; },
    onError: (cb) => { errorListeners.add(cb); return () => { errorListeners.delete(cb); }; },
    pause: () => { channel.pause(); },
    resume: () => { channel.resume(); },
    kill: (signal = 'TERM') => {
      try { channel.signal(signal); } catch { }
      try { channel.close(); } catch { }
    },
  };
}

export class RemoteHost {
  readonly id: string;
  private cfg: HostConfig;
  private status: RemoteStatus = 'disconnected';
  private lastError: string | undefined;
  private lastAuthFailure: AuthFailureDetail | undefined;
  private lastAuthError: Error | null = null;
  private lastAuthLabel: string | undefined;
  private statusChangedAt = Date.now();
  private client: Client | null = null;
  private reconnectAttempts = 0;
  private reconnectFailure: Error | undefined;
  private reconnectRound?: { promise: Promise<Error | undefined>; finish: (error?: Error) => void };
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectionEpoch = 0;
  private inFlightConnect: Promise<void> | null = null;
  private attemptAbort: AbortController | null = null;
  private inFlightReadyCheck: {
    epoch: number;
    promise: Promise<
      | { kind: 'current' }
      | { kind: 'cancelled' }
      | { kind: 'reconnect'; attempt: Promise<void>; trust: { allowFirstTrust: boolean; trustedOnFirstUse: boolean } }
    >;
  } | null = null;
  private connectionTrust = { allowFirstTrust: true, trustedOnFirstUse: false };
  private hostKeyUnverified = false;
  private userDisconnected = false;
  private disposed = false;
  private networkRecoveryArmed = false;
  private readySinceConnect = false;
  private events = new EventEmitter();
  private readonly log: RemoteHostDeps['logger'];
  private readonly hostKeys?: HostKeyStore;
  private readonly formatHostKeyError?: RemoteHostDeps['formatHostKeyError'];
  private readonly formatAgentUnavailableError?: RemoteHostDeps['formatAgentUnavailableError'];
  private hostKeyError: string | null = null;
  private hostKeyMismatch: HostSnapshot['hostKeyMismatch'];
  private verifiedHostKey: { key: string; fingerprint: string } | null = null;
  private forwards = new Map<string, ForwardRecord>();
  private forwardListenerClient: Client | null = null;

  private readonly captureDialAdmission?: RemoteHostDeps['captureDialAdmission'];
  private readonly requestPassphrase?: RemoteHostDeps['requestPassphrase'];
  private readonly captureReconnectTarget?: RemoteHostDeps['captureReconnectTarget'];

  constructor(config: HostConfig, deps: RemoteHostDeps) {
    this.id = config.id;
    this.cfg = config;
    this.log = deps.logger;
    this.hostKeys = deps.hostKeys;
    this.captureDialAdmission = deps.captureDialAdmission;
    this.requestPassphrase = deps.requestPassphrase;
    this.captureReconnectTarget = deps.captureReconnectTarget;
    this.formatHostKeyError = deps.formatHostKeyError;
    this.formatAgentUnavailableError = deps.formatAgentUnavailableError;
  }

  get config(): HostConfig {
    return this.cfg;
  }

  getStatus(): RemoteStatus {
    return this.status;
  }

  updateConfig(next: HostConfig): void {
    if (next.id !== this.cfg.id) {
      throw new Error(`RemoteHost.updateConfig: id mismatch (${next.id} != ${this.cfg.id})`);
    }
    this.hostKeyMismatch = undefined;
    this.cfg = next;
    this.events.emit('status', this.snapshot());
  }

  snapshot(): HostSnapshot {
    return {
      config: this.cfg,
      status: this.status,
      lastError: this.lastError,
      authFailure: this.lastAuthFailure
        ? { ...this.lastAuthFailure, identities: [...this.lastAuthFailure.identities] }
        : undefined,
      hostKeyMismatch: this.hostKeyMismatch ? { ...this.hostKeyMismatch } : undefined,
      lastAuthLabel: this.lastAuthLabel,
      statusChangedAt: this.statusChangedAt,
    };
  }

  onStatus(listener: StatusListener): () => void {
    this.events.on('status', listener);
    return () => this.events.off('status', listener);
  }

  waitForReconnect(previousReadyAt: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = (error?: unknown) => {
        offStatus();
        this.events.off('reconnect-failed', failed);
        signal.removeEventListener('abort', abort);
        if (error === undefined) resolve();
        else reject(error);
      };
      const failed = (error: Error) => settle(error);
      const abort = () => settle(signal.reason);
      const check = ({ status, statusChangedAt }: HostSnapshot) => {
        if (status === 'ready' && statusChangedAt > previousReadyAt) settle();
        else if (status === 'disconnected') settle(new Error('SSH host was disconnected'));
        else if (this.reconnectFailure) settle(this.reconnectFailure);
      };
      const offStatus = this.onStatus(check);
      this.events.on('reconnect-failed', failed);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else check(this.snapshot());
    });
  }

  async connect(options: ConnectOpts = {}): Promise<void> {
    if (this.disposed) throw cancelledError();
    if (this.reconnectRound) {
      const { promise } = this.reconnectRound;
      const { signal } = options;
      signal?.throwIfAborted();
      let onAbort: (() => void) | undefined;
      const error = await (signal ? Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }) : promise);
      signal?.throwIfAborted();
      if (error) throw error;
      if (this.getStatus() !== 'ready') throw new Error(this.lastError ?? 'SSH host was disconnected');
      if (options.allowFirstTrust === false && this.connectionTrust.trustedOnFirstUse) throw unverifiedHostError();
      return;
    }
    if (this.getStatus() === 'ready') {
      return this.ensureReadyTrustCurrent(options);
    }
    if (this.status === 'connecting' || this.status === 'authenticating') {
      const trust = this.connectionTrust;
      try {
        if (this.inFlightConnect) {
          await this.inFlightConnect;
        } else {
          await this.waitForTerminal();
        }
      } catch (error) {
        if (options.allowFirstTrust !== false && !trust.allowFirstTrust && !this.userDisconnected && !this.disposed
            && (error as { code?: string }).code === 'SSH_HOST_UNVERIFIED') {
          return this.connect(options);
        }
        throw error;
      }
      if (this.getStatus() === 'ready') {
        if (options.allowFirstTrust === false && trust.trustedOnFirstUse) throw unverifiedHostError();
        return;
      }
      if (this.lastAuthError) throw this.lastAuthError;
      throw new Error(this.lastError ?? 'connect failed');
    }

    this.clearReconnectTimer();
    this.userDisconnected = false;
    this.networkRecoveryArmed = false;
    this.readySinceConnect = false;
    this.reconnectAttempts = 0;
    this.reconnectFailure = undefined;
    await this.startConnectAttempt(options);
  }

  async assertReadyHostKeyCurrent(): Promise<void> {
    await this.captureReadyHostKey();
  }

  async captureReadyHostKey(): Promise<{ fingerprint: string; assertCurrent(): void }> {
    const epoch = this.connectionEpoch;
    const verified = this.verifiedHostKey;
    const assertCurrent = () => {
      if (this.disposed || this.connectionEpoch !== epoch || this.getStatus() !== 'ready') throw cancelledError();
    };
    assertCurrent();
    const trusted = verified && await this.isVerifiedHostKeyCurrent();
    assertCurrent();
    if (!trusted) throw unverifiedHostError();
    return { fingerprint: verified.fingerprint, assertCurrent };
  }

  retryAfterNetworkChange(): boolean {
    if (this.disposed || !this.networkRecoveryArmed || this.status !== 'failed' || this.userDisconnected || this.hostKeyError) {
      return false;
    }
    this.networkRecoveryArmed = false;
    this.reconnectAttempts = 0;
    this.log.info('ssh retrying after network change', { id: this.id });
    this.scheduleReconnect();
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.disconnect();
  }

  async disconnect(): Promise<void> {
    this.userDisconnected = true;
    this.networkRecoveryArmed = false;
    this.connectionEpoch += 1;
    this.attemptAbort?.abort(cancelledError());
    this.verifiedHostKey = null;
    this.clearReconnectTimer();
    this.finishReconnectRound(new Error('SSH host was disconnected'));
    this.markForwardsDisarmed();
    if (this.client) {
      try {
        this.client.end();
      } catch {
      }
      this.client = null;
    }
    this.setStatus('disconnected');
  }

  async exec(cmd: string, opts?: ExecOpts): Promise<ExecResult> {
    const client = this.requireReady();
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const label = opts?.label ?? 'exec';
    const maxOutputBytes = opts?.maxOutputBytes ?? 16 * 1024 * 1024;
    const capActive = maxOutputBytes !== 0;

    opts?.signal?.throwIfAborted();
    return await new Promise<ExecResult>((resolve, reject) => {
      let active: ClientChannel | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const complete = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', abort);
        return true;
      };
      const close = (channel: ClientChannel | undefined) => {
        try { channel?.signal('TERM'); } catch { }
        try { channel?.close(); } catch { }
      };
      const fail = (error: unknown, stop = false) => {
        if (!complete()) return;
        if (stop) close(active);
        reject(error);
      };
      const abort = () => fail(opts?.signal?.reason, true);
      const timeOut = () => fail(new Error(`${label} timed out after ${timeoutMs}ms`), true);

      const onChannel = (err: Error | undefined, channel: ClientChannel) => {
        if (settled) { close(channel); return; }
        if (err) { fail(err); return; }
        active = channel;
        timer ??= setTimeout(timeOut, timeoutMs);

        let stdout = '';
        let stderr = '';

        let stdoutBytes = 0;
        let stderrBytes = 0;
        let truncated = false;
        const teardownOnCap = (): void => {
          if (truncated) return;
          truncated = true;
          try { channel.signal('TERM'); } catch { }
          try { channel.close(); } catch { }
        };
        const takeCapped = (chunk: Buffer, usedBytes: number): Buffer | null => {
          if (!capActive) return chunk;
          if (usedBytes >= maxOutputBytes) { teardownOnCap(); return null; }
          if (usedBytes + chunk.length <= maxOutputBytes) return chunk;
          teardownOnCap();
          return chunk.subarray(0, maxOutputBytes - usedBytes);
        };

        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        channel.on('data', (chunk: Buffer) => {
          const kept = takeCapped(chunk, stdoutBytes);
          if (!kept) return;
          stdoutBytes += kept.length;
          stdout += stdoutDecoder.write(kept);
        });
        channel.stderr.on('data', (chunk: Buffer) => {
          const kept = takeCapped(chunk, stderrBytes);
          if (!kept) return;
          stderrBytes += kept.length;
          stderr += stderrDecoder.write(kept);
        });
        channel.on('close', (exitCode: number | null, signal: string | null) => {
          if (!complete()) return;
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();
          resolve({ stdout, stderr, exitCode, signal, ...(truncated ? { truncated: true } : {}) });
        });
        channel.on('error', (error: Error) => fail(error));

        if (opts?.input != null) {
          try {
            opts.signal?.throwIfAborted();
            opts.beforeInput?.();
            channel.write(opts.input);
            channel.end();
          } catch (error) {
            fail(error, true);
          }
        }
      };
      try {
        if (opts?.signal) {
          opts.signal.addEventListener('abort', abort, { once: true });
          timer = setTimeout(timeOut, timeoutMs);
        }
        opts?.beforeDispatch?.();
        client.exec(cmd, { env: opts?.env }, onChannel);
      } catch (error) {
        fail(error);
      }
    });
  }

  async execStream(cmd: string, opts?: ExecStreamOpts): Promise<ExecStreamHandle> {
    opts?.signal?.throwIfAborted();
    const client = this.requireReady();
    return await new Promise<ExecStreamHandle>((resolve, reject) => {
      const execOpts: { pty?: boolean | object; env?: Record<string, string> } = {};
      if (opts?.pty) execOpts.pty = true;
      if (opts?.env) execOpts.env = opts.env;

      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const complete = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', abort);
        return true;
      };
      const fail = (error: unknown) => { if (complete()) reject(error); };
      const abort = () => fail(opts?.signal?.reason);
      if (opts?.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => fail(new Error(`execStream setup timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs);
        timer.unref?.();
      }
      try {
        opts?.signal?.addEventListener('abort', abort, { once: true });
        opts?.beforeDispatch?.();
        opts?.signal?.throwIfAborted();
        client.exec(cmd, execOpts, (err, channel) => {
          if (!complete()) {
            if (opts?.signal?.aborted) { try { channel?.signal('TERM'); } catch { } }
            try { channel?.close(); } catch { }
            return;
          }
          if (err) return reject(err);
          resolve(wrapChannel(channel));
        });
      } catch (error) { fail(error); }
    });
  }

  async ensureRemoteForward(spec: RemoteForwardSpec): Promise<RemoteForward> {
    if (
      !spec.localHost ||
      /\s/.test(spec.localHost) ||
      spec.localHost.includes("'") ||
      spec.localHost.includes('"')
    ) {
      throw new Error(`ensureRemoteForward: invalid localHost "${spec.localHost}"`);
    }
    if (!Number.isInteger(spec.localPort) || spec.localPort < 1 || spec.localPort > 65535) {
      throw new Error(`ensureRemoteForward: invalid localPort ${spec.localPort}`);
    }
    if (
      spec.preferredRemotePort !== undefined &&
      (!Number.isInteger(spec.preferredRemotePort) ||
        spec.preferredRemotePort < 1 ||
        spec.preferredRemotePort > 65535)
    ) {
      throw new Error(`ensureRemoteForward: invalid preferredRemotePort ${spec.preferredRemotePort}`);
    }
    if (spec.exactRemotePort && spec.preferredRemotePort === undefined) {
      throw new Error('ensureRemoteForward: exactRemotePort requires preferredRemotePort');
    }
    spec.admission?.assertCurrent();
    const key = forwardKey(spec);
    const existing = this.forwards.get(key);
    if (existing) {
      if (existing.spec.admission !== spec.admission) throw new Error('SSH forward belongs to a different operation');
      if (!existing.armed && this.status === 'ready') {
        await this.armWithStaleRetry(existing);
      }
      return this.forwardHandle(key, existing);
    }

    const record: ForwardRecord = {
      spec,
      remotePort: spec.preferredRemotePort ?? DEFAULT_REMOTE_FORWARD_PORT_BASE,
      armed: false,
      refCount: 0,
      lastLocalErrorAt: 0,
      localErrorCount: 0,
      lastLocalErrorLoggedCount: 0,
    };
    this.forwards.set(key, record);
    if (this.status === 'ready') {
      try { await this.armWithStaleRetry(record); }
      catch (error) {
        if (spec.admission) await this.closeForwardRecord(key, record);
        throw error;
      }
    }
    return this.forwardHandle(key, record);
  }

  private async armWithStaleRetry(record: ForwardRecord): Promise<void> {
    try {
      await this.armForwardDeduped(record);
    } catch (err) {
      if (err instanceof StaleForwardArmError && this.status === 'ready') {
        await this.armForwardDeduped(record);
        return;
      }
      throw err;
    }
  }

  listRemoteForwards(): Array<{ localHost: string; localPort: number; remotePort: number; armed: boolean }> {
    return Array.from(this.forwards.values()).map((r) => ({
      localHost: r.spec.localHost,
      localPort: r.spec.localPort,
      remotePort: r.remotePort,
      armed: r.armed,
    }));
  }

  async closeRemoteForward(localHost: string, localPort: number): Promise<void> {
    const key = `${localHost}:${localPort}`;
    const record = this.forwards.get(key);
    if (!record) return;
    record.refCount = 0;
    await this.closeForwardRecord(key, record);
  }

  async closeAllRemoteForwards(): Promise<void> {
    const keys = Array.from(this.forwards.keys());
    for (const key of keys) {
      const record = this.forwards.get(key);
      if (!record) continue;
      record.refCount = 0;
      await this.closeForwardRecord(key, record);
    }
  }

  private forwardHandle(key: string, record: ForwardRecord): RemoteForward {
    record.refCount += 1;
    let closed = false;
    return {
      get remotePort() {
        return record.remotePort;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        record.refCount -= 1;
        if (record.refCount > 0) return;
        await this.closeForwardRecord(key, record);
      },
    };
  }

  private async closeForwardRecord(key: string, record: ForwardRecord): Promise<void> {
    if (this.forwards.get(key) !== record) return;
    this.forwards.delete(key);
    record.armed = false;
    if (this.status === 'ready' && this.client) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.log.warn('unforwardIn timed out — proceeding (server remnant dies with connection)', {
            id: this.id,
            port: record.remotePort,
          });
          resolve();
        }, 5_000);
        timer.unref?.();
        try {
          this.client!.unforwardIn('127.0.0.1', record.remotePort, () => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }

  private async armForward(record: ForwardRecord): Promise<void> {
    const client = this.requireReady();
    this.attachForwardListener(client);

    const base = record.spec.preferredRemotePort ?? DEFAULT_REMOTE_FORWARD_PORT_BASE;
    const candidates = record.spec.exactRemotePort ? [base] : [record.remotePort];
    if (!record.spec.exactRemotePort) {
      for (let i = 0; i < REMOTE_FORWARD_PORT_SCAN_SPAN; i++) {
        if (!candidates.includes(base + i)) candidates.push(base + i);
      }
    }
    const errors: string[] = [];
    for (const port of candidates) {
      record.spec.admission?.assertCurrent();
      const bound = await new Promise<number | null>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          settled = true;
          errors.push(`${port}: forwardIn timed out after 10s`);
          resolve(null);
        }, 10_000);
        timer.unref?.();
        try {
          client.forwardIn('127.0.0.1', port, (err, boundPort) => {
            clearTimeout(timer);
            if (settled) {
              if (!err) {
                this.log.warn('late forwardIn success after watchdog timeout — unbinding', {
                  id: this.id,
                  port: boundPort || port,
                });
                try {
                  client.unforwardIn('127.0.0.1', boundPort || port, () => { });
                } catch { }
              }
              return;
            }
            settled = true;
            if (err) {
              errors.push(`${port}: ${err.message}`);
              resolve(null);
            } else {
              resolve(boundPort || port);
            }
          });
        } catch (err) {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          errors.push(`${port}: ${(err as Error).message}`);
          resolve(null);
        }
      });
      if (bound == null) continue;
      if (this.forwards.get(forwardKey(record.spec)) !== record) {
        this.log.warn('forward closed while arming — unbinding just-bound port', {
          id: this.id,
          port: bound,
        });
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), 5_000);
          timer.unref?.();
          try {
            client.unforwardIn('127.0.0.1', bound, () => {
              clearTimeout(timer);
              resolve();
            });
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
        throw new Error(`remote forward to ${forwardKey(record.spec)} was closed while arming`);
      }
      if (this.client !== client) {
        this.log.warn('forwardIn resolved on a stale connection — unbinding and re-arming', {
          id: this.id,
          port: bound,
        });
        try {
          client.unforwardIn('127.0.0.1', bound, () => { });
        } catch { }
        throw new StaleForwardArmError(
          `remote forward to ${forwardKey(record.spec)} armed on a stale connection`,
        );
      }
      record.remotePort = bound;
      record.armed = true;
      this.log.info('ssh remote forward armed', {
        id: this.id,
        remotePort: bound,
        localTarget: forwardKey(record.spec),
      });
      return;
    }
    throw new Error(
      `remote port forwarding failed on ${this.id} (tried 127.0.0.1:${candidates.join(',')}). ` +
      `The remote sshd may disallow remote forwarding (AllowTcpForwarding) or the ports are busy. ` +
      errors.slice(0, 3).join('; '),
    );
  }

  private async rearmForwards(): Promise<void> {
    for (const record of this.forwards.values()) {
      const prevPort = record.remotePort;
      record.armed = false;
      let armed = false;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 2 && !armed; attempt++) {
        try {
          await this.armForwardDeduped(record);
          armed = true;
        } catch (err) {
          lastErr = err as Error;
          if (!(err instanceof StaleForwardArmError)) break;
        }
      }
      if (!armed) {
        this.log.warn('ssh remote forward re-arm failed', {
          id: this.id,
          localTarget: forwardKey(record.spec),
          error: lastErr?.message,
        });
        continue;
      }
      if (record.remotePort !== prevPort) {
        this.log.warn('ssh remote forward re-bound to a different port', {
          id: this.id,
          prevPort,
          remotePort: record.remotePort,
        });
        try {
          record.spec.onRearmed?.(record.remotePort);
        } catch { }
      }
    }
  }

  private armForwardDeduped(record: ForwardRecord): Promise<void> {
    if (record.armed) return Promise.resolve();
    if (!record.arming) {
      const p = this.armForward(record).finally(() => {
        if (record.arming === p) record.arming = undefined;
      });
      record.arming = p;
    }
    return record.arming;
  }

  private attachForwardListener(client: Client): void {
    if (this.forwardListenerClient === client) return;
    this.forwardListenerClient = client;
    client.on('tcp connection', (details: TcpConnectionDetails, accept, reject) => {
      this.handleForwardedConnection(details, accept, reject);
    });
  }

  private handleForwardedConnection(
    details: TcpConnectionDetails,
    accept: () => ClientChannel,
    reject: () => void,
  ): void {
    if (
      details.srcIP !== '127.0.0.1'
      && details.srcIP !== '::1'
      && details.srcIP !== '::ffff:127.0.0.1'
    ) {
      this.log.warn('ssh remote forward: rejecting non-loopback forwarded connection', {
        id: this.id,
        srcIP: details.srcIP,
        destPort: details.destPort,
      });
      reject();
      return;
    }
    let record: ForwardRecord | undefined;
    for (const r of this.forwards.values()) {
      if (r.armed && r.remotePort === details.destPort) {
        record = r;
        break;
      }
    }
    if (!record) {
      reject();
      return;
    }
    const rec = record;
    try { rec.spec.admission?.assertCurrent(); } catch { reject(); return; }
    const channel = accept();
    const sock = net.connect({ host: rec.spec.localHost, port: rec.spec.localPort });

    const retired = () => { sock.destroy(); channel.destroy(); };
    rec.spec.admission?.signal.addEventListener('abort', retired, { once: true });
    sock.once('close', () => rec.spec.admission?.signal.removeEventListener('abort', retired));

    sock.on('error', (err) => {
      rec.localErrorCount += 1;
      const now = Date.now();
      if (now - rec.lastLocalErrorAt > 30_000) {
        rec.lastLocalErrorAt = now;
        const suppressed = rec.localErrorCount - rec.lastLocalErrorLoggedCount - 1;
        rec.lastLocalErrorLoggedCount = rec.localErrorCount;
        this.log.warn('ssh remote forward: local target unreachable', {
          id: this.id,
          localTarget: forwardKey(rec.spec),
          error: err.message,
          suppressedCount: suppressed,
        });
      }
      sock.destroy();
      try { channel.close(); } catch { }
    });
    channel.on('error', () => {
      sock.destroy();
    });
    channel.on('close', () => {
      sock.destroy();
    });
    sock.on('close', () => {
      try { channel.close(); } catch { }
    });
    channel.pipe(sock);
    sock.pipe(channel);
  }

  private requireReady(): Client {
    if (this.status !== 'ready' || !this.client) {
      throw new Error(`remote host "${this.id}" is not ready (status=${this.status})`);
    }
    return this.client;
  }

  private async verifyHostKey(
    hostKey: Buffer,
    storeKey: string,
    isCurrentAttempt: () => boolean,
    trust: { allowFirstTrust: boolean; trustedOnFirstUse: boolean },
    strict = false,
    confirm?: (candidate: HostKeyCandidate, isCurrent: () => boolean) => Promise<boolean>,
  ): Promise<boolean> {
    if (!isCurrentAttempt()) return false;
    const store = this.hostKeys;
    if (!store) {
      if (isCurrentAttempt()) {
        this.hostKeyError = this.hostKeyFailure({ kind: 'missing', host: storeKey });
      }
      this.log.error('ssh host key store missing — refusing connect', { id: this.id });
      return false;
    }
    store.reload();
    if (!isCurrentAttempt()) return false;
    const presented = hostKeyFingerprint(hostKey);
    let stored: string | null;
    try {
      stored = await store.get(storeKey);
    } catch (err) {
      if (isCurrentAttempt()) {
        this.hostKeyError = this.hostKeyFailure({
          kind: 'read', host: storeKey, filePath: store.filePath,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      this.log.error('ssh known-hosts read failed — refusing connect', {
        id: this.id,
        error: (err as Error).message,
      });
      return false;
    }
    if (!isCurrentAttempt()) return false;

    const decision = decideHostKey(stored, presented);
    if (decision === 'match') {
      this.verifiedHostKey = { key: storeKey, fingerprint: presented };
      return true;
    }
    if (confirm && (!strict || stored !== null) && await confirm({ key: storeKey, expected: stored, fingerprint: presented }, isCurrentAttempt)) {
      if (!isCurrentAttempt()) return false;
      this.verifiedHostKey = { key: storeKey, fingerprint: presented };
      return true;
    }
    if (decision === 'trust-new') {
      if (!trust.allowFirstTrust || strict) {
        this.hostKeyUnverified = true;
        this.hostKeyError = unverifiedHostError().message;
        return false;
      }
      if (!isCurrentAttempt()) return false;
      try {
        await store.set(storeKey, presented, isCurrentAttempt);
      } catch (err) {
        if (isCurrentAttempt()) {
          this.hostKeyError = this.hostKeyFailure({
            kind: 'write', host: storeKey, filePath: store.filePath,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
        this.log.error('ssh known-hosts write failed — refusing connect', {
          id: this.id,
          error: (err as Error).message,
        });
        return false;
      }
      if (!isCurrentAttempt()) return false;
      this.verifiedHostKey = { key: storeKey, fingerprint: presented };
      trust.trustedOnFirstUse = true;
      this.log.info('ssh host key trusted on first use', {
        id: this.id,
        host: storeKey,
        fingerprint: presented,
      });
      return true;
    }
    if (isCurrentAttempt()) {
      this.hostKeyMismatch = { host: storeKey, trusted: stored!, presented };
      this.hostKeyError = this.hostKeyFailure({
        kind: 'mismatch', host: storeKey, filePath: store.filePath, fingerprint: presented,
      });
    }
    this.log.error('ssh host key mismatch — refusing connect', {
      id: this.id,
      host: storeKey,
      presented,
      trusted: stored,
    });
    return false;
  }

  private async ensureReadyTrustCurrent(options: ConnectOpts): Promise<void> {
    if (!this.hostKeys || !this.verifiedHostKey) return;
    const epochBefore = this.connectionEpoch;
    let check = this.inFlightReadyCheck;
    if (!check || check.epoch !== epochBefore) {
      const promise = (async () => {
        const current = await this.isVerifiedHostKeyCurrent();
        if (this.disposed || this.connectionEpoch !== epochBefore || this.getStatus() !== 'ready') {
          return { kind: 'cancelled' as const };
        }
        if (current) {
          return { kind: 'current' as const };
        }
        this.teardownClientForReverify();
        const attempt = this.startConnectAttempt(options);
        void attempt.catch(() => undefined);
        return { kind: 'reconnect' as const, attempt, trust: this.connectionTrust };
      })();
      check = { epoch: epochBefore, promise };
      this.inFlightReadyCheck = check;
      void promise.finally(() => {
        if (this.inFlightReadyCheck?.promise === promise) {
          this.inFlightReadyCheck = null;
        }
      });
    }

    const result = await check.promise;
    if (result.kind === 'current') return;
    if (result.kind === 'cancelled') throw cancelledError();
    try {
      await result.attempt;
    } catch (error) {
      if (options.allowFirstTrust !== false && !result.trust.allowFirstTrust && !this.userDisconnected && !this.disposed
          && (error as { code?: string }).code === 'SSH_HOST_UNVERIFIED') {
        return this.connect(options);
      }
      throw error;
    }
    if (options.allowFirstTrust === false && result.trust.trustedOnFirstUse) {
      throw unverifiedHostError();
    }
  }

  private teardownClientForReverify(): void {
    this.connectionEpoch += 1;
    this.clearReconnectTimer();
    this.userDisconnected = false;
    this.networkRecoveryArmed = false;
    this.readySinceConnect = false;
    this.reconnectAttempts = 0;
    this.verifiedHostKey = null;
    this.markForwardsDisarmed();
    if (this.client) {
      const staleClient = this.client;
      this.client = null;
      try {
        staleClient.end();
      } catch {
      }
    }
  }

  private async isVerifiedHostKeyCurrent(): Promise<boolean> {
    const store = this.hostKeys;
    const verified = this.verifiedHostKey;
    if (!store || !verified) return true;
    const expectedKey = hostKeyId(this.cfg.hostname, this.cfg.port, this.cfg.hostKeyAlias);
    if (verified.key !== expectedKey) return false;
    store.reload();
    try {
      return (await store.get(expectedKey)) === verified.fingerprint;
    } catch {
      return false;
    }
  }

  private hostKeyFailure(details: HostKeyErrorDetails): string {
    if (this.formatHostKeyError) return this.formatHostKeyError(details);
    if (details.kind === 'missing') {
      return 'SSH host key verification is not configured; refusing to connect without it.';
    }
    const location = details.filePath ? `\nTrusted host keys file:\n${details.filePath}` : '';
    if (details.kind === 'read' || details.kind === 'write') {
      const action = details.kind === 'read' ? 'read trusted host keys' : 'persist trusted host key';
      return `Failed to ${action}: ${details.reason}. Connection refused.${location}`;
    }
    const recovery = details.filePath
      ? `\nCindy does not read ~/.ssh/known_hosts. The old fingerprint is stored in:\n${details.filePath}` +
        `\nThe entry key is "${details.host}".\nIf you have verified that this change is trustworthy, quit Cindy, ` +
        `remove only this entry, keep the file and all other hosts, then reconnect. ` +
        `The new fingerprint will be saved on first connection. Do not delete the entire file.`
      : '\nCindy does not read ~/.ssh/known_hosts. Verify the change with the server administrator before updating the trusted host key store.';
    return `SSH host key changed for ${details.host} (${details.fingerprint}) and no longer matches the ` +
      `key previously trusted by Cindy. This may mean the server was reinstalled or a man-in-the-middle attack. ` +
      `Connection refused.${recovery}`;
  }

  private async doConnect(options: ConnectOpts | undefined, signal: AbortSignal): Promise<void> {
    const assertDial = this.captureDialAdmission?.();
    const assertAdmitted = () => { signal.throwIfAborted(); assertDial?.(); };
    assertAdmitted();
    const trust = this.connectionTrust;
    const attemptEpoch = ++this.connectionEpoch;
    const isCurrentAttempt = (): boolean => !this.disposed && attemptEpoch === this.connectionEpoch;
    const attemptConfig: HostConfig = {
      ...this.cfg,
      ...(this.cfg.sshAuthentication
        ? {
            sshAuthentication: {
              ...this.cfg.sshAuthentication,
              configuredIdentityFiles: [
                ...this.cfg.sshAuthentication.configuredIdentityFiles,
              ],
              ...(this.cfg.sshAuthentication.allowedAgentFingerprints
                ? {
                    allowedAgentFingerprints: [
                      ...this.cfg.sshAuthentication.allowedAgentFingerprints,
                    ],
                  }
                : {}),
            },
          }
        : {}),
    };
    this.setStatus('connecting');
    this.hostKeyError = null;
    this.hostKeyUnverified = false;
    this.hostKeyMismatch = undefined;
    this.verifiedHostKey = null;
    this.lastAuthError = null;

    let auth: ResolvedAuth;
    let ssh2: typeof import('ssh2');
    let assertReconnectCurrent: (() => void) | undefined;
    try {
      if (!options && this.captureReconnectTarget) {
        assertReconnectCurrent = await this.captureReconnectTarget(attemptConfig);
        if (!isCurrentAttempt()) throw cancelledError();
        assertAdmitted();
      }
      auth = await resolveAuth(attemptConfig, assertDial ? async () => {
        assertAdmitted();
        const passphrase = await this.requestPassphrase?.(attemptConfig, signal);
        assertAdmitted();
        if (!isCurrentAttempt()) throw cancelledError();
        return passphrase ?? null;
      } : undefined);
      if (!isCurrentAttempt()) throw cancelledError();
      ssh2 = await loadSsh2();
    } catch (err) {
      if (!isCurrentAttempt()) throw cancelledError();
      const authError = (err as { code?: string }).code === 'SSH_AGENT_UNAVAILABLE'
        ? agentUnavailableError(err as Error, this.formatAgentUnavailableError,
          (err as Error & { agentUnavailableReason?: AgentUnavailableReason }).agentUnavailableReason)
        : err;
      const msg = (authError as Error).message;
      this.lastError = msg;
      this.lastAuthFailure = undefined;
      this.lastAuthError = authError instanceof Error ? authError : new Error(msg);
      this.setStatus('failed');
      throw authError;
    }

    if (!isCurrentAttempt()) throw cancelledError();

    try { assertAdmitted(); }
    catch (error) { this.setStatus('failed'); throw error; }
    const attemptHostKeyId = hostKeyId(
      attemptConfig.hostname,
      attemptConfig.port,
      attemptConfig.hostKeyAlias,
    );
    const strictHostKey = attemptConfig.strictHostKeyChecking === true;
    const client = new ssh2.Client();
    this.client = client;
    const handshake = new AbortController();
    let accepted = false;
    let tcpConnected = false;
    let handshakeCompleted = false;
    const isActiveAccepted = (): boolean => accepted && isCurrentAttempt() && this.client === client;
    const canVerify = () => {
      if (!isCurrentAttempt() || this.client !== client) return false;
      if (accepted) return true;
      try { assertAdmitted(); return true; } catch { return false; }
    };

    const connectConfig: ConnectConfig = {
      host: attemptConfig.hostname,
      port: attemptConfig.port,
      username: attemptConfig.user,
      readyTimeout: options?.confirmHostKey ? 120_000 : READY_TIMEOUT_MS,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      hostVerifier: (hostKey: Buffer, verify: (valid: boolean) => void): void => {
        if (!canVerify()) {
          verify(false);
          return;
        }
        const confirm = !accepted && options?.confirmHostKey;
        void this.verifyHostKey(hostKey, attemptHostKeyId, canVerify, trust, strictHostKey,
          confirm ? (candidate, isCurrent) => confirm(candidate, isCurrent, handshake.signal) : undefined).then(
          (valid) => verify(canVerify() && valid),
          () => verify(false),
        );
      },
      ...(auth.agent ? { agent: auth.agent } : {}),
      ...(auth.privateKey ? { privateKey: auth.privateKey } : {}),
      ...(auth.passphrase ? { passphrase: auth.passphrase } : {}),
    };

    this.log.debug('ssh connecting', {
      id: this.id,
      hostname: attemptConfig.hostname,
      port: attemptConfig.port,
      auth: auth.label,
    });

    let detachAbort: (() => void) | undefined;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let refusedBeforeDial = true;

      const teardownUnacceptedClient = () => {
        if (this.client === client) this.client = null;
        if (refusedBeforeDial) return;
        try {
          if (typeof client.destroy === 'function') client.destroy();
          else client.end();
        } catch {
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        handshake.abort();
        if (isCurrentAttempt()) {
          void this.disconnect();
        } else {
          teardownUnacceptedClient();
        }
        reject(cancelledError());
      };
      const onReady = () => {
        if (settled) return;
        if (!canVerify()) { onAbort(); return; }
        settled = true;
        accepted = true;
        this.lastError = undefined;
        this.lastAuthFailure = undefined;
        this.lastAuthLabel = auth.label;
        this.reconnectFailure = undefined;
        this.reconnectAttempts = 0;
        this.networkRecoveryArmed = false;
        this.readySinceConnect = true;
        this.finishReconnectRound();
        this.setStatus('ready');
        this.log.info('ssh ready', { id: this.id, auth: auth.label });
        void this.rearmForwards();
        resolve();
      };

      const onError = (err: Error, preDialRefusal = false) => {
        if (!isCurrentAttempt()) {
          if (!settled) {
            settled = true;
            handshake.abort();
            teardownUnacceptedClient();
            reject(cancelledError());
          }
          return;
        }
        if (settled) {
          if (!isActiveAccepted()) return;
          this.handlePostReadyError(err);
          return;
        }
        settled = true;
        handshake.abort();
        const dialTimeout = dialTimeoutError({
          cause: err,
          tcpConnected,
          handshakeCompleted,
          host: attemptConfig.hostname,
          port: attemptConfig.port,
        });
        const agentError = !this.hostKeyError && (err as Error & { level?: string }).level === 'agent'
          ? agentUnavailableError(err, this.formatAgentUnavailableError,
            attemptConfig.sshAuthentication?.identityAgent !== undefined ? 'endpoint-unavailable' : undefined)
          : undefined;
        this.lastAuthFailure = !this.hostKeyError && !agentError && isAuthFailure(err.message)
          ? authFailureDetail(attemptConfig, {
              cause: err.message,
              pinnedIdentityFiles: auth.pinnedIdentityFiles,
              agentOutcome: auth.readAgentAuthOutcome?.() ?? null,
            })
          : undefined;
        this.lastError = this.hostKeyError
          ? this.hostKeyError
          : agentError
            ? agentError.message
            : this.lastAuthFailure
              ? formatAuthFailureHint(this.lastAuthFailure)
              : dialTimeout
                ? dialTimeout.message
                : err.message;
        teardownUnacceptedClient();
        this.setStatus('failed');
        this.log.warn('ssh connect failed', {
          id: this.id,
          error: err.message,
          ...(dialTimeout ? { dialStage: dialTimeout.code } : {}),
          ...connectFailureHint(err),
        });
        if (preDialRefusal) {
          reject(err);
          return;
        }
        const rejectErr = agentError ?? this.hostKeyRejection() ?? dialTimeout ?? new Error(this.lastError);
        (rejectErr as Error & { cause?: unknown }).cause = err;
        reject(rejectErr);
      };

      const onClose = () => {
        if (!isCurrentAttempt()) {
          if (!settled) {
            settled = true;
            handshake.abort();
            teardownUnacceptedClient();
            reject(cancelledError());
          }
          return;
        }
        if (!settled) {
          settled = true;
          handshake.abort();
          const msg = this.hostKeyError ?? 'connection closed before ready';
          this.lastError = msg;
          this.lastAuthFailure = undefined;
          if (this.client === client) this.client = null;
          this.setStatus('failed');
          reject(this.hostKeyRejection() ?? new Error(msg));
          return;
        }
        if (!isActiveAccepted()) return;
        this.handlePostReadyClose();
      };

      client.on('connect', () => {
        tcpConnected = true;
      });
      client.on('handshake', () => {
        handshakeCompleted = true;
        if (!settled && isCurrentAttempt()) this.setStatus('authenticating');
      });
      client.on('ready', onReady);
      client.on('error', (err: Error) => onError(err, false));
      client.on('close', onClose);
      signal.addEventListener('abort', onAbort, { once: true });
      detachAbort = () => signal.removeEventListener('abort', onAbort);

      try {
        assertReconnectCurrent?.();
        assertAdmitted();
        refusedBeforeDial = false;
        client.connect(connectConfig);
      } catch (err) {
        onError(err as Error, refusedBeforeDial);
      } finally {
        delete auth.passphrase;
        delete connectConfig.passphrase;
      }
    }).finally(() => detachAbort?.());
  }

  private startConnectAttempt(options?: ConnectOpts): Promise<void> {
    const allowFirstTrust = !this.captureDialAdmission
      && (options ? options.allowFirstTrust !== false : this.connectionTrust.allowFirstTrust);
    this.connectionTrust = { allowFirstTrust, trustedOnFirstUse: false };
    const abort = new AbortController();
    this.attemptAbort = abort;
    const signal = options?.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
    const attempt = this.doConnect(options, signal);
    this.inFlightConnect = attempt;
    const clear = () => {
      if (this.inFlightConnect === attempt) this.inFlightConnect = null;
      if (this.attemptAbort === abort) this.attemptAbort = null;
    };
    void attempt.then(clear, clear);
    return attempt;
  }

  private handlePostReadyError(err: Error): void {
    this.lastError = err.message;
    this.lastAuthFailure = undefined;
    this.log.warn('ssh post-ready error', { id: this.id, error: err.message });
  }

  private handlePostReadyClose(): void {
    this.client = null;
    this.verifiedHostKey = null;
    this.markForwardsDisarmed();
    if (this.userDisconnected) {
      this.setStatus('disconnected');
      return;
    }
    if (this.hostKeyError) {
      this.clearReconnectTimer();
      this.finishReconnectFailure(this.hostKeyRejection() ?? new Error(this.hostKeyError));
      return;
    }
    if (this.lastError && isAuthFailure(this.lastError)) {
      this.log.info('ssh skipping reconnect (auth failure is deterministic)', {
        id: this.id,
      });
      this.finishReconnectFailure(new Error('SSH reauthentication failed'));
      return;
    }
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.networkRecoveryArmed = this.readySinceConnect;
      this.finishReconnectFailure(new Error('SSH automatic reconnect attempts exhausted'));
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectFailure = undefined;
    if (!this.reconnectRound) {
      let finish!: (error?: Error) => void;
      const promise = new Promise<Error | undefined>((resolve) => { finish = resolve; });
      this.reconnectRound = { promise, finish };
    }
    this.reconnectAttempts += 1;
    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * 2 ** (this.reconnectAttempts - 1),
      30_000,
    );
    this.setStatus('reconnecting');
    if (this.disposed || this.userDisconnected) return;
    this.log.info('ssh scheduling reconnect', {
      id: this.id,
      attempt: this.reconnectAttempts,
      delayMs: delay,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      const round = this.reconnectRound;
      const attempt = this.startConnectAttempt();
      const attemptEpoch = this.connectionEpoch;
      void attempt.catch((err) => {
        if (this.disposed || this.userDisconnected || this.reconnectRound !== round || this.connectionEpoch !== attemptEpoch) {
          return;
        }
        if (this.hostKeyError) {
          this.finishReconnectFailure(this.hostKeyRejection() ?? new Error(this.hostKeyError));
          return;
        }
        const code = (err as { code?: unknown } | null)?.code;
        if (this.captureDialAdmission && (code === 'PRECONDITION_FAILED' || code === 'OWNER_CHANGED'
          || code === 'SSH_PASSPHRASE_REQUIRED')) {
          this.finishReconnectFailure(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (this.lastError && isAuthFailure(this.lastError)) {
          this.log.info('ssh skipping reconnect (auth failure is deterministic)', {
            id: this.id,
          });
          this.finishReconnectFailure(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          this.scheduleReconnect();
          return;
        }
        this.networkRecoveryArmed = this.readySinceConnect;
        this.log.warn('ssh reconnect exhausted', {
          id: this.id, error: (err as Error).message, ...connectFailureHint(err),
        });
        this.finishReconnectFailure(err instanceof Error ? err : new Error(String(err)));
      });
    }, delay);
  }

  private finishReconnectRound(error?: Error): void {
    const round = this.reconnectRound;
    this.reconnectRound = undefined;
    round?.finish(error);
  }

  private finishReconnectFailure(error: Error): void {
    this.reconnectFailure = error;
    this.finishReconnectRound(error);
    this.setStatus('failed');
    this.events.emit('reconnect-failed', error);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private markForwardsDisarmed(): void {
    for (const record of this.forwards.values()) {
      record.armed = false;
      record.arming = undefined;
    }
    this.forwardListenerClient = null;
  }

  private setStatus(next: RemoteStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.statusChangedAt = Date.now();
    this.events.emit('status', this.snapshot(), next === 'failed' ? this.hostKeyRejection() : undefined);
  }

  private hostKeyRejection(): Error | undefined {
    if (this.hostKeyUnverified) return unverifiedHostError();
    if (this.hostKeyMismatch) {
      return Object.assign(new Error(this.hostKeyError ?? undefined), { code: 'SSH_HOST_KEY_MISMATCH' });
    }
    return undefined;
  }

  private waitForTerminal(): Promise<void> {
    if (this.status !== 'connecting' && this.status !== 'authenticating') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const off = this.onStatus((snap) => {
        if (snap.status !== 'connecting' && snap.status !== 'authenticating') {
          off();
          resolve();
        }
      });
    });
  }
}
