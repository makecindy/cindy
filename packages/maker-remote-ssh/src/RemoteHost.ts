import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Client, ConnectConfig, ClientChannel, TcpConnectionDetails } from 'ssh2';
import { loadSsh2 } from './loadSsh2.js';

import type { AuthFailureDetail, HostConfig, HostConnectionConfig, HostSnapshot, ProxyJumpHop, RemoteStatus } from './types.js';
import { resolveAuth, type AgentAuthOutcome, type ResolvedAuth } from './credentials.js';
import type { AgentUnavailableReason } from './sshAuthentication.js';
import { type HostKeyStore, hostKeyFingerprint, hostKeyId, decideHostKey } from './hostKeys.js';
import { dialTimeoutError } from './dialTimeout.js';
import { redactSshSensitiveText } from './sshRedaction.js';

export interface RemoteHostDeps {
  logger: {
    debug(msg: string, ctx?: Record<string, unknown>): void;
    info(msg: string, ctx?: Record<string, unknown>): void;
    warn(msg: string, ctx?: Record<string, unknown>): void;
    error(msg: string, ctx?: Record<string, unknown>): void;
  };
  hostKeys?: HostKeyStore;
  captureDialAdmission?: () => () => void;
  requestPassphrase?: (config: HostConnectionConfig, signal: AbortSignal) => Promise<string | null>;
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

type JumpConnectionStream = {
  destroy?: () => void;
  end?: () => void;
  close?: () => void;
};

interface JumpConnectionResources {
  clients: Client[];
  channels: JumpConnectionStream[];
  cleaned: boolean;
  cancel: AbortController;
}

interface AttemptFailureError extends Error {
  sshFailureRecorded?: boolean;
}

interface ProxyJumpAttemptContext {
  signal: AbortSignal;
  options: ConnectOpts | undefined;
  trust: { allowFirstTrust: boolean; trustedOnFirstUse: boolean };
  isCurrentAttempt: () => boolean;
  assertAdmitted: () => void;
  dialAdmissionCaptured: boolean;
  resources: JumpConnectionResources;
  onHopLost: (hop: ProxyJumpHop, hopIndex: number, cause?: Error) => void;
}

function cloneAuthenticationMetadata(
  metadata: NonNullable<HostConnectionConfig['sshAuthentication']>,
): NonNullable<HostConnectionConfig['sshAuthentication']> {
  return {
    ...metadata,
    configuredIdentityFiles: [...metadata.configuredIdentityFiles],
    ...(metadata.allowedAgentFingerprints
      ? { allowedAgentFingerprints: [...metadata.allowedAgentFingerprints] }
      : {}),
  };
}

function cloneHostConnection(config: HostConnectionConfig): HostConnectionConfig {
  return {
    ...config,
    ...(config.sshAuthentication
      ? { sshAuthentication: cloneAuthenticationMetadata(config.sshAuthentication) }
      : {}),
  };
}

function cloneHostConfig(config: HostConfig): HostConfig {
  return {
    ...cloneHostConnection(config),
    ...(config.displayName !== undefined ? { displayName: config.displayName } : {}),
    source: config.source,
    managedByCindy: config.managedByCindy,
    ...(config.managedAliasConflict ? { managedAliasConflict: true } : {}),
    ...(config.proxyJump ? { proxyJump: config.proxyJump.map((hop) => ({ ...cloneHostConnection(hop) })) } : {}),
  };
}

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

function pinnedIdentityFilesFor(cfg: HostConnectionConfig, explicit?: readonly string[]): string[] {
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
  cfg: HostConnectionConfig,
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

export function authFailureHint(cfg: HostConnectionConfig, options: AuthFailureHintOptions = {}): string {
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
  private activeJumpConnections: JumpConnectionResources | null = null;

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

  async connect(options: ConnectOpts = {}): Promise<void> {
    if (this.disposed) throw cancelledError();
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
    this.markForwardsDisarmed();
    this.cleanupJumpResources();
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
    recordVerifiedHostKey = true,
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
      if (recordVerifiedHostKey) this.verifiedHostKey = { key: storeKey, fingerprint: presented };
      return true;
    }
    let confirmAttempted = false;
    if (confirm && (!strict || stored !== null)) {
      confirmAttempted = true;
      const confirmed = await confirm(
        { key: storeKey, expected: stored, fingerprint: presented },
        isCurrentAttempt,
      );
      if (!isCurrentAttempt()) return false;
      if (confirmed) {
        if (recordVerifiedHostKey) this.verifiedHostKey = { key: storeKey, fingerprint: presented };
        return true;
      }
    }
    if (decision === 'trust-new') {
      if (confirmAttempted) {
        if (isCurrentAttempt()) {
          this.hostKeyUnverified = true;
          this.hostKeyError = unverifiedHostError().message;
        }
        return false;
      }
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
      if (recordVerifiedHostKey) this.verifiedHostKey = { key: storeKey, fingerprint: presented };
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
    this.cleanupJumpResources();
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

  private cleanupJumpResources(
    resources: JumpConnectionResources | null = this.activeJumpConnections,
  ): void {
    if (!resources || resources.cleaned) return;
    resources.cleaned = true;
    resources.cancel.abort();
    for (const channel of resources.channels.splice(0)) {
      this.closeJumpChannel(channel);
    }
    for (const client of resources.clients.splice(0)) {
      try {
        client.end();
      } catch {
      }
      try {
        if (typeof client.destroy === 'function') client.destroy();
      } catch {
      }
    }
    if (this.activeJumpConnections === resources) {
      this.activeJumpConnections = null;
    }
  }

  private closeJumpChannel(channel: JumpConnectionStream): void {
    try {
      if (typeof channel.destroy === 'function') channel.destroy();
      else if (typeof channel.close === 'function') channel.close();
      else channel.end?.();
    } catch {
    }
  }

  private hopContextLabel(hop: HostConnectionConfig, hopIndex: number): string {
    return `ProxyJump hop #${hopIndex + 1} "${hop.id}" (${hop.hostname}:${hop.port})`;
  }

  private finalizeHopFailure(
    error: Error,
    hop: HostConnectionConfig,
    hopIndex: number,
    details: {
      lastAuthFailure?: AuthFailureDetail;
      setLastAuthError?: boolean;
      logContext?: Record<string, unknown>;
    },
  ): Error {
    const label = this.hopContextLabel(hop, hopIndex);
    const safeMessage = redactSshSensitiveText(hop, error.message);
    const message = safeMessage.includes(label) ? safeMessage : `${label}: ${safeMessage}`;
    let annotated = error;
    if (annotated.message !== message) {
      const source = annotated as Error & {
        code?: unknown;
        agentUnavailableReason?: unknown;
        cause?: unknown;
      };
      const wrapped = new Error(message) as Error & {
        code?: unknown;
        agentUnavailableReason?: unknown;
        cause?: unknown;
      };
      if (source.code !== undefined) wrapped.code = source.code;
      if (source.agentUnavailableReason !== undefined) {
        wrapped.agentUnavailableReason = source.agentUnavailableReason;
      }
      const sourceCause = source.cause ?? source;
      if (sourceCause instanceof Error) {
        const causeMessage = redactSshSensitiveText(hop, sourceCause.message);
        if (causeMessage !== sourceCause.message) {
          const sourceCauseCode = (sourceCause as { code?: unknown }).code;
          const safeCause = Object.assign(new Error(causeMessage), {
            name: sourceCause.name,
            ...(typeof sourceCauseCode === 'string' ? { code: sourceCauseCode } : {}),
          });
          wrapped.cause = safeCause;
        } else {
          wrapped.cause = sourceCause;
        }
      } else {
        wrapped.cause = sourceCause;
      }
      annotated = wrapped;
    }
    (annotated as AttemptFailureError).sshFailureRecorded = true;
    this.lastError = annotated.message;
    this.lastAuthFailure = details.lastAuthFailure;
    if (details.setLastAuthError) this.lastAuthError = annotated;
    this.setStatus('failed');
    this.log.warn('ssh connect failed', {
      id: this.id,
      error: annotated.message,
      hop: hop.id,
      hopHostname: hop.hostname,
      hopPort: hop.port,
      hopIndex: hopIndex + 1,
      ...details.logContext,
    });
    return annotated;
  }

  private hopConnectionFailure(
    hop: ProxyJumpHop,
    hopIndex: number,
    auth: ResolvedAuth,
    details: {
      cause: Error;
      tcpConnected: boolean;
      handshakeCompleted: boolean;
      agentOutcome?: AgentAuthOutcome | null;
      closedBeforeReady?: boolean;
    },
  ): Error {
    const cause = details.cause;
    if (this.hostKeyError) {
      const rejection = this.hostKeyRejection() ?? new Error(this.hostKeyError);
      const failure = this.finalizeHopFailure(rejection, hop, hopIndex, {
        lastAuthFailure: undefined,
      });
      this.hostKeyError = failure.message;
      return failure;
    }
    const agentError = (cause as Error & { level?: string }).level === 'agent'
      ? agentUnavailableError(
          cause,
          this.formatAgentUnavailableError,
          hop.sshAuthentication?.identityAgent !== undefined ? 'endpoint-unavailable' : undefined,
        )
      : undefined;
    if (agentError) {
      return this.finalizeHopFailure(agentError, hop, hopIndex, {
        lastAuthFailure: undefined,
      });
    }
    const dialTimeout = details.closedBeforeReady
      ? null
      : dialTimeoutError({
          cause,
          tcpConnected: details.tcpConnected,
          handshakeCompleted: details.handshakeCompleted,
          host: hop.hostname,
          port: hop.port,
        });
    if (dialTimeout) {
      return this.finalizeHopFailure(dialTimeout, hop, hopIndex, {
        lastAuthFailure: undefined,
        logContext: { dialStage: dialTimeout.code },
      });
    }
    if (!details.closedBeforeReady && isAuthFailure(cause.message)) {
      const label = this.hopContextLabel(hop, hopIndex);
      const lastAuthFailure = authFailureDetail(hop, {
        cause: redactSshSensitiveText(hop, `${label}: ${cause.message}`),
        pinnedIdentityFiles: auth.pinnedIdentityFiles,
        agentOutcome: details.agentOutcome ?? null,
      });
      const failure = this.finalizeHopFailure(new Error(formatAuthFailureHint(lastAuthFailure)), hop, hopIndex, {
        lastAuthFailure,
      });
      failure.cause = cause;
      return failure;
    }
    const error = details.closedBeforeReady ? new Error('connection closed before ready') : cause;
    return this.finalizeHopFailure(error, hop, hopIndex, {
      lastAuthFailure: undefined,
    });
  }

  private async connectJumpHop(
    hop: ProxyJumpHop,
    hopIndex: number,
    ssh2: typeof import('ssh2'),
    sock: JumpConnectionStream | undefined,
    context: ProxyJumpAttemptContext,
  ): Promise<Client> {
    const stageConfig = cloneHostConnection(hop);
    let auth: ResolvedAuth;
    try {
      auth = await resolveAuth(stageConfig, context.dialAdmissionCaptured ? async () => {
        context.assertAdmitted();
        const passphrase = await this.requestPassphrase?.(stageConfig, context.signal);
        context.assertAdmitted();
        if (!context.isCurrentAttempt()) throw cancelledError();
        return passphrase ?? null;
      } : undefined);
    } catch (err) {
      if (!context.isCurrentAttempt()) throw cancelledError();
      if (context.signal.aborted) {
        if (context.isCurrentAttempt()) void this.disconnect();
        throw cancelledError();
      }
      const raw = err instanceof Error ? err : new Error(String(err));
      const wrapped = (raw as { code?: string }).code === 'SSH_AGENT_UNAVAILABLE'
        ? agentUnavailableError(raw, this.formatAgentUnavailableError,
            (raw as Error & { agentUnavailableReason?: AgentUnavailableReason }).agentUnavailableReason)
        : raw;
      const failure = this.finalizeHopFailure(wrapped, hop, hopIndex, {
        lastAuthFailure: undefined,
        setLastAuthError: true,
      });
      throw failure;
    }
    if (!context.isCurrentAttempt()) throw cancelledError();
    if (context.signal.aborted) {
      if (context.isCurrentAttempt()) void this.disconnect();
      throw cancelledError();
    }
    try {
      context.assertAdmitted();
    } catch (error) {
      this.setStatus('failed');
      throw error;
    }
    if (context.resources.cleaned) throw cancelledError();

    const attemptHostKeyId = hostKeyId(hop.hostname, hop.port, hop.hostKeyAlias);
    const strictHostKey = hop.strictHostKeyChecking === true;
    const client = new ssh2.Client();
    context.resources.clients.push(client);
    const handshake = new AbortController();
    let accepted = false;
    let settled = false;
    let lost = false;
    let tcpConnected = false;
    let handshakeCompleted = false;
    const isActiveHop = (): boolean => context.isCurrentAttempt() && !context.resources.cleaned;
    const isActiveAccepted = (): boolean =>
      accepted && isActiveHop() && context.resources.clients.includes(client);
    const canVerify = (): boolean => {
      if (!isActiveHop()) return false;
      if (accepted) return true;
      try {
        context.assertAdmitted();
        return true;
      } catch {
        return false;
      }
    };

    const connectConfig: ConnectConfig = {
      host: hop.hostname,
      port: hop.port,
      username: hop.user,
      readyTimeout: context.options?.confirmHostKey ? 120_000 : READY_TIMEOUT_MS,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      hostVerifier: (hostKey: Buffer, verify: (valid: boolean) => void): void => {
        if (!canVerify()) {
          verify(false);
          return;
        }
        const confirm = !accepted && context.options?.confirmHostKey;
        void this.verifyHostKey(
          hostKey,
          attemptHostKeyId,
          canVerify,
          context.trust,
          strictHostKey,
          confirm
            ? (candidate, isCurrent) => confirm(candidate, isCurrent, handshake.signal)
            : undefined,
          false,
        ).then(
          (valid) => verify(canVerify() && valid),
          () => verify(false),
        );
      },
      ...(auth.agent ? { agent: auth.agent } : {}),
      ...(auth.privateKey ? { privateKey: auth.privateKey } : {}),
      ...(auth.passphrase ? { passphrase: auth.passphrase } : {}),
    };
    if (sock) {
      (connectConfig as unknown as { sock?: JumpConnectionStream }).sock = sock;
    }

    this.log.debug('ssh proxyjump hop connecting', {
      id: this.id,
      hop: hop.id,
      hostname: hop.hostname,
      port: hop.port,
      hopIndex: hopIndex + 1,
      auth: auth.label,
      viaSock: sock !== undefined,
    });

    let detachAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        let removeAbort = (): void => {};
        const destroyStageClient = (): void => {
          try {
            if (typeof client.destroy === 'function') client.destroy();
            else client.end();
          } catch {
          }
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          handshake.abort();
          removeAbort();
          destroyStageClient();
          if (context.isCurrentAttempt()) void this.disconnect();
          reject(cancelledError());
        };
        const onResourcesCancel = (): void => {
          if (settled) return;
          settled = true;
          handshake.abort();
          removeAbort();
          destroyStageClient();
          reject(cancelledError());
        };
        const onReady = (): void => {
          if (settled) return;
          if (!canVerify()) {
            onAbort();
            return;
          }
          settled = true;
          accepted = true;
          removeAbort();
          this.log.debug('ssh proxyjump hop ready', {
            id: this.id,
            hop: hop.id,
            hostname: hop.hostname,
            port: hop.port,
            hopIndex: hopIndex + 1,
            auth: auth.label,
          });
          resolve();
        };
        const onError = (err: Error): void => {
          if (!isActiveHop()) {
            if (settled) return;
            settled = true;
            handshake.abort();
            removeAbort();
            destroyStageClient();
            reject(cancelledError());
            return;
          }
          if (settled) {
            if (!isActiveAccepted() || lost) return;
            lost = true;
            context.onHopLost(hop, hopIndex, err);
            return;
          }
          const failure = this.hopConnectionFailure(hop, hopIndex, auth, {
            cause: err,
            tcpConnected,
            handshakeCompleted,
            agentOutcome: auth.readAgentAuthOutcome?.() ?? null,
          });
          settled = true;
          handshake.abort();
          removeAbort();
          destroyStageClient();
          reject(failure);
        };
        const onClose = (): void => {
          if (!isActiveHop()) {
            if (settled) return;
            settled = true;
            handshake.abort();
            removeAbort();
            reject(cancelledError());
            return;
          }
          if (settled) {
            if (!isActiveAccepted() || lost) return;
            lost = true;
            context.onHopLost(hop, hopIndex);
            return;
          }
          const failure = this.hopConnectionFailure(hop, hopIndex, auth, {
            cause: new Error('connection closed before ready'),
            tcpConnected,
            handshakeCompleted,
            agentOutcome: auth.readAgentAuthOutcome?.() ?? null,
            closedBeforeReady: true,
          });
          settled = true;
          handshake.abort();
          removeAbort();
          destroyStageClient();
          reject(failure);
        };
        removeAbort = (): void => {
          context.signal.removeEventListener('abort', onAbort);
          context.resources.cancel.signal.removeEventListener('abort', onResourcesCancel);
        };
        client.on('connect', () => {
          tcpConnected = true;
        });
        client.on('handshake', () => {
          handshakeCompleted = true;
          if (!settled && isActiveHop()) this.setStatus('authenticating');
        });
        client.on('ready', onReady);
        client.on('error', (err: Error) => onError(err));
        client.on('close', onClose);
        if (context.signal.aborted) {
          onAbort();
          return;
        }
        if (context.resources.cancel.signal.aborted) {
          onResourcesCancel();
          return;
        }
        context.signal.addEventListener('abort', onAbort, { once: true });
        context.resources.cancel.signal.addEventListener('abort', onResourcesCancel, { once: true });
        detachAbort = removeAbort;
        try {
          context.assertAdmitted();
          if (!context.isCurrentAttempt()) throw cancelledError();
          client.connect(connectConfig);
        } catch (err) {
          onError(err as Error);
        } finally {
          delete auth.passphrase;
          delete connectConfig.passphrase;
        }
      });
    } finally {
      detachAbort?.();
      delete auth.passphrase;
      delete connectConfig.passphrase;
    }
    return client;
  }

  private async forwardHopChannel(params: {
    sourceClient: Client;
    sourceHop: ProxyJumpHop;
    sourceHopIndex: number;
    destination: HostConnectionConfig;
    destinationKind: 'hop' | 'target';
    destinationHopIndex?: number;
    signal: AbortSignal;
    isCurrentAttempt: () => boolean;
    resources: JumpConnectionResources;
    assertAdmitted: () => void;
  }): Promise<JumpConnectionStream> {
    const destinationLabel = params.destinationKind === 'hop'
      ? this.hopContextLabel(params.destination, params.destinationHopIndex ?? 0)
      : `target "${params.destination.id}" (${params.destination.hostname}:${params.destination.port})`;
    return await new Promise<JumpConnectionStream>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let cleanup = (): void => {};
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(this.finalizeHopFailure(error, params.sourceHop, params.sourceHopIndex, {
          lastAuthFailure: undefined,
        }));
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (params.isCurrentAttempt()) void this.disconnect();
        reject(cancelledError());
      };
      const onResourcesCancel = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(cancelledError());
      };
      cleanup = (): void => {
        params.signal.removeEventListener('abort', onAbort);
        params.resources.cancel.signal.removeEventListener('abort', onResourcesCancel);
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      if (params.resources.cancel.signal.aborted) {
        onResourcesCancel();
        return;
      }
      params.signal.addEventListener('abort', onAbort, { once: true });
      params.resources.cancel.signal.addEventListener('abort', onResourcesCancel, { once: true });
      timer = setTimeout(() => {
        fail(new Error(
          `${this.hopContextLabel(params.sourceHop, params.sourceHopIndex)} could not forward to ${destinationLabel}: timed out`,
        ));
      }, READY_TIMEOUT_MS);
      timer.unref?.();
      try {
        params.assertAdmitted();
        if (!params.isCurrentAttempt()) throw cancelledError();
        if (typeof params.sourceClient.forwardOut !== 'function') {
          throw new Error('SSH client does not support port forwarding');
        }
        params.sourceClient.forwardOut(
          '127.0.0.1',
          0,
          params.destination.hostname,
          params.destination.port,
          (err, channel) => {
            const stream = channel as unknown as JumpConnectionStream | undefined;
            if (settled) {
              if (stream) this.closeJumpChannel(stream);
              return;
            }
            if (err || !stream) {
              fail(new Error(
                `${this.hopContextLabel(params.sourceHop, params.sourceHopIndex)} could not forward to ${destinationLabel}: ${err?.message ?? 'no channel returned'}`,
              ));
              return;
            }
            if (!params.isCurrentAttempt() || params.resources.cleaned) {
              settled = true;
              cleanup();
              this.closeJumpChannel(stream);
              reject(cancelledError());
              return;
            }
            try {
              params.assertAdmitted();
            } catch (error) {
              settled = true;
              cleanup();
              this.closeJumpChannel(stream);
              reject(error);
              return;
            }
            settled = true;
            cleanup();
            params.resources.channels.push(stream);
            resolve(stream);
          },
        );
      } catch (error) {
        if (params.signal.aborted) {
          onAbort();
          return;
        }
        if (!params.isCurrentAttempt()) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(cancelledError());
          }
          return;
        }
        fail(error as Error);
      }
    });
  }

  private handlePostReadyJumpLoss(message: string): void {
    this.lastError = message;
    this.lastAuthFailure = undefined;
    const target = this.client;
    this.client = null;
    this.verifiedHostKey = null;
    this.markForwardsDisarmed();
    this.cleanupJumpResources();
    if (target) {
      try {
        if (typeof target.destroy === 'function') target.destroy();
        else target.end();
      } catch {
      }
      try {
        target.end();
      } catch {
      }
    }
    this.log.warn('ssh post-ready error', {
      id: this.id,
      error: message,
      jumpLost: true,
    });
    this.handlePostReadyClose();
  }

  private async doConnect(options: ConnectOpts | undefined, signal: AbortSignal): Promise<void> {
    const assertDial = this.captureDialAdmission?.();
    const assertAdmitted = () => { signal.throwIfAborted(); assertDial?.(); };
    assertAdmitted();
    const trust = this.connectionTrust;
    const attemptEpoch = ++this.connectionEpoch;
    const isCurrentAttempt = (): boolean => !this.disposed && attemptEpoch === this.connectionEpoch;
    const attemptConfig = cloneHostConfig(this.cfg);
    const hops: ProxyJumpHop[] = (attemptConfig.proxyJump ?? []).map((hop) => ({
      ...cloneHostConnection(hop),
    }));
    this.setStatus('connecting');
    this.hostKeyError = null;
    this.hostKeyUnverified = false;
    this.hostKeyMismatch = undefined;
    this.verifiedHostKey = null;
    this.lastAuthError = null;

    this.cleanupJumpResources();
    const resources: JumpConnectionResources = {
      clients: [],
      channels: [],
      cleaned: false,
      cancel: new AbortController(),
    };
    this.activeJumpConnections = resources;
    let targetReady = false;
    let targetFailFromJump: ((error: Error) => void) | undefined;
    let chainLossReject: ((error: Error) => void) | undefined;
    const chainLoss = new Promise<never>((_, reject) => { chainLossReject = reject; });
    void chainLoss.catch(() => undefined);
    const raceChainLoss = <T>(operation: Promise<T>): Promise<T> =>
      Promise.race([operation, chainLoss]);
    const onHopLost = (hop: ProxyJumpHop, hopIndex: number, cause?: Error): void => {
      if (!isCurrentAttempt() || resources.cleaned) return;
      const label = this.hopContextLabel(hop, hopIndex);
      const reason = cause?.message ? `: ${redactSshSensitiveText(hop, cause.message)}` : '';
      const message = `${label} disconnected${reason}`;
      if (targetReady) {
        this.handlePostReadyJumpLoss(message);
        return;
      }
      const error = new Error(message);
      if (targetFailFromJump) {
        targetFailFromJump(error);
        return;
      }
      const failure = this.finalizeHopFailure(error, hop, hopIndex, {
        lastAuthFailure: undefined,
        logContext: { jumpLost: true },
      });
      chainLossReject?.(failure);
    };
    const hopAttemptContext: ProxyJumpAttemptContext = {
      signal,
      options,
      trust,
      isCurrentAttempt,
      assertAdmitted,
      dialAdmissionCaptured: assertDial !== undefined,
      resources,
      onHopLost,
    };

    let auth: ResolvedAuth;
    let ssh2: typeof import('ssh2');
    let assertReconnectCurrent: (() => void) | undefined;
    let targetSock: JumpConnectionStream | undefined;
    try {
      if (!options && this.captureReconnectTarget) {
        assertReconnectCurrent = await this.captureReconnectTarget(attemptConfig);
        if (!isCurrentAttempt()) throw cancelledError();
        assertAdmitted();
      }
      if (hops.length === 0) {
        auth = await resolveAuth(attemptConfig, assertDial ? async () => {
          assertAdmitted();
          const passphrase = await this.requestPassphrase?.(attemptConfig, signal);
          assertAdmitted();
          if (!isCurrentAttempt()) throw cancelledError();
          return passphrase ?? null;
        } : undefined);
        if (!isCurrentAttempt()) throw cancelledError();
        ssh2 = await loadSsh2();
      } else {
        const unsupportedHopIndex = hops.findIndex(
          (hop) => hop.sshAuthentication?.unsupportedReason,
        );
        if (unsupportedHopIndex >= 0) {
          const hop = hops[unsupportedHopIndex]!;
          const reason = hop.sshAuthentication!.unsupportedReason!;
          const error = Object.assign(new Error(
            `SSH config authentication is outside Cindy's supported subset: ${reason}. `
            + 'Terminal ssh may still work with this configuration.',
          ), { code: 'SSH_CONFIG_AUTH_UNSUPPORTED' });
          throw this.finalizeHopFailure(error, hop, unsupportedHopIndex, {
            lastAuthFailure: undefined,
            setLastAuthError: true,
          });
        }
        if (attemptConfig.sshAuthentication?.unsupportedReason) {
          await resolveAuth(attemptConfig);
        }
        ssh2 = await loadSsh2();
        if (!isCurrentAttempt()) throw cancelledError();
        assertAdmitted();
        let previous: { client: Client; hop: ProxyJumpHop; index: number } | undefined;
        for (let index = 0; index < hops.length; index += 1) {
          if (!isCurrentAttempt()) throw cancelledError();
          assertAdmitted();
          const hop = hops[index]!;
          let sock: JumpConnectionStream | undefined;
          if (previous) {
            sock = await raceChainLoss(this.forwardHopChannel({
              sourceClient: previous.client,
              sourceHop: previous.hop,
              sourceHopIndex: previous.index,
              destination: hop,
              destinationKind: 'hop',
              destinationHopIndex: index,
              signal,
              isCurrentAttempt,
              resources,
              assertAdmitted,
            }));
          }
          const client = await raceChainLoss(this.connectJumpHop(
            hop,
            index,
            ssh2,
            sock,
            hopAttemptContext,
          ));
          previous = { client, hop, index };
        }
        if (previous) {
          targetSock = await raceChainLoss(this.forwardHopChannel({
            sourceClient: previous.client,
            sourceHop: previous.hop,
            sourceHopIndex: previous.index,
            destination: attemptConfig,
            destinationKind: 'target',
            signal,
            isCurrentAttempt,
            resources,
            assertAdmitted,
          }));
        }
        auth = await raceChainLoss(resolveAuth(attemptConfig, assertDial ? async () => {
          assertAdmitted();
          const passphrase = await this.requestPassphrase?.(attemptConfig, signal);
          assertAdmitted();
          if (!isCurrentAttempt()) throw cancelledError();
          return passphrase ?? null;
        } : undefined));
        if (!isCurrentAttempt()) throw cancelledError();
        if (signal.aborted) {
          if (isCurrentAttempt()) void this.disconnect();
          throw cancelledError();
        }
      }
    } catch (err) {
      this.cleanupJumpResources(resources);
      if (!isCurrentAttempt()) throw cancelledError();
      if (signal.aborted) {
        void this.disconnect();
        throw cancelledError();
      }
      if ((err as AttemptFailureError).sshFailureRecorded) throw err;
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

    if (!isCurrentAttempt()) {
      this.cleanupJumpResources(resources);
      throw cancelledError();
    }

    try { assertAdmitted(); }
    catch (error) {
      this.cleanupJumpResources(resources);
      this.setStatus('failed');
      throw error;
    }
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
    if (targetSock) {
      (connectConfig as unknown as { sock?: JumpConnectionStream }).sock = targetSock;
    }

    this.log.debug('ssh connecting', {
      id: this.id,
      hostname: attemptConfig.hostname,
      port: attemptConfig.port,
      auth: auth.label,
      proxyJumpHops: hops.length,
    });

    let detachAbort: (() => void) | undefined;
    try {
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

        const onJumpFailure = (err: Error) => {
          if (settled) return;
          settled = true;
          handshake.abort();
          teardownUnacceptedClient();
          this.lastError = err.message;
          this.lastAuthFailure = undefined;
          this.lastAuthError = null;
          this.setStatus('failed');
          this.log.warn('ssh connect failed', {
            id: this.id,
            error: err.message,
            jumpLost: true,
          });
          (err as AttemptFailureError).sshFailureRecorded = true;
          reject(err);
        };
        targetFailFromJump = onJumpFailure;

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
          targetReady = true;
          this.lastError = undefined;
          this.lastAuthFailure = undefined;
          this.lastAuthLabel = auth.label;
          this.reconnectAttempts = 0;
          this.networkRecoveryArmed = false;
          this.readySinceConnect = true;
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
      });
    } catch (err) {
      this.cleanupJumpResources(resources);
      throw err;
    } finally {
      detachAbort?.();
      targetFailFromJump = undefined;
    }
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
    const target = this.client;
    this.client = null;
    if (target) {
      try {
        target.end();
      } catch {
      }
      try {
        if (typeof target.destroy === 'function') target.destroy();
      } catch {
      }
    }
    this.verifiedHostKey = null;
    this.markForwardsDisarmed();
    this.cleanupJumpResources();
    if (this.userDisconnected) {
      this.setStatus('disconnected');
      return;
    }
    if (this.hostKeyError) {
      this.clearReconnectTimer();
      this.setStatus('failed');
      return;
    }
    if (this.lastError && isAuthFailure(this.lastError)) {
      this.log.info('ssh skipping reconnect (auth failure is deterministic)', {
        id: this.id,
      });
      this.setStatus('failed');
      return;
    }
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.networkRecoveryArmed = this.readySinceConnect;
      this.setStatus('failed');
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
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
      const attempt = this.startConnectAttempt();
      const attemptEpoch = this.connectionEpoch;
      void attempt.catch((err) => {
        if (this.disposed || this.connectionEpoch !== attemptEpoch || this.userDisconnected || this.hostKeyError) {
          return;
        }
        const code = (err as { code?: unknown } | null)?.code;
        if (this.captureDialAdmission && (code === 'PRECONDITION_FAILED' || code === 'OWNER_CHANGED'
          || code === 'SSH_PASSPHRASE_REQUIRED')) {
          this.setStatus('failed');
          return;
        }
        if (this.lastError && isAuthFailure(this.lastError)) {
          this.log.info('ssh skipping reconnect (auth failure is deterministic)', {
            id: this.id,
          });
          this.setStatus('failed');
          return;
        }
        if (this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          this.scheduleReconnect();
        } else {
          this.networkRecoveryArmed = this.readySinceConnect;
          this.setStatus('failed');
          this.log.warn('ssh reconnect exhausted', {
            id: this.id,
            error: (err as Error).message,
            ...connectFailureHint(err),
          });
        }
      });
    }, delay);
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
