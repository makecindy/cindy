import { parseSharedTaskPeer } from './sharedTaskPeer.js';

export const REMOTE_DISABLED_COOLDOWN_BASE_MS = 5 * 60_000;
export const REMOTE_DISABLED_COOLDOWN_MAX_MS = 30 * 60_000;
export const REMOTE_DISABLED_COOLDOWN_MAX_PEERS = 256;
export const PEER_UNREACHABLE_BACKOFF_BASE_MS = 60_000;
export const PEER_UNREACHABLE_BACKOFF_MAX_MS = 5 * 60_000;

const REMOTE_DISABLED_CODES = new Set(['REMOTE_DISABLED', 'DEVICE_LINK_REMOTE_DISABLED']);
const REMOTE_DISABLED_MESSAGE_RE = /\[(?:DEVICE_LINK_)?REMOTE_DISABLED\]/;
const DETERMINISTIC_REMOTE_REFUSAL_CODES = new Set([
  'REMOTE_DISABLED',
  'DEVICE_LINK_REMOTE_DISABLED',
  'ACCESS_REVOKED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'CONTROL_DISABLED',
  'DEVICE_LINK_CONTROL_DISABLED',
]);
const DETERMINISTIC_REMOTE_REFUSAL_MESSAGE_RE =
  /\[(?:DEVICE_LINK_)?(?:REMOTE_DISABLED|ACCESS_REVOKED|CONTROL_DISABLED)\]/;
const PEER_OFFLINE_CODES = new Set(['DEVICE_OFFLINE', 'DEVICE_LINK_DEVICE_OFFLINE']);
const PEER_OFFLINE_MESSAGE_RE = /\[(?:DEVICE_LINK_)?DEVICE_OFFLINE\]/;
const TRANSIENT_PEER_UNREACHABLE_CODES = new Set([
  'NOT_CONNECTED',
  'DEVICE_LINK_NOT_CONNECTED',
  'LINK_NOT_OPEN',
]);
const TRANSIENT_PEER_UNREACHABLE_MESSAGE_RE = /\[(?:DEVICE_LINK_)?(?:NOT_CONNECTED|LINK_NOT_OPEN)\]/;

function matchesErrorCode(error: unknown, codes: ReadonlySet<string>, messagePattern: RegExp): boolean {
  if (typeof error === 'string') {
    return messagePattern.test(error);
  }
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && codes.has(code)) return true;
  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && messagePattern.test(message);
}

export function isRemoteDisabledError(error: unknown): boolean {
  return matchesErrorCode(error, REMOTE_DISABLED_CODES, REMOTE_DISABLED_MESSAGE_RE);
}

export function isDeterministicRemoteRefusalError(error: unknown): boolean {
  return matchesErrorCode(error, DETERMINISTIC_REMOTE_REFUSAL_CODES, DETERMINISTIC_REMOTE_REFUSAL_MESSAGE_RE);
}

export function isTransientPeerUnreachableError(error: unknown): boolean {
  return matchesErrorCode(error, TRANSIENT_PEER_UNREACHABLE_CODES, TRANSIENT_PEER_UNREACHABLE_MESSAGE_RE);
}

export function isPeerOfflineError(error: unknown): boolean {
  return matchesErrorCode(error, PEER_OFFLINE_CODES, PEER_OFFLINE_MESSAGE_RE);
}

interface CooldownEntry {
  failures: number;
  nextProbeAt: number;
  unreachable: boolean;
}

export interface RemoteDisabledPeerCooldownOptions {
  now?: () => number;
  baseMs?: number;
  maxMs?: number;
  unreachableBaseMs?: number;
  unreachableMaxMs?: number;
  maxPeers?: number;
}

export class RemoteDisabledPeerCooldown {
  private readonly now: () => number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly unreachableBaseMs: number;
  private readonly unreachableMaxMs: number;
  private readonly maxPeers: number;
  private readonly entries = new Map<string, CooldownEntry>();

  constructor(options: RemoteDisabledPeerCooldownOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.baseMs = options.baseMs ?? REMOTE_DISABLED_COOLDOWN_BASE_MS;
    this.maxMs = Math.max(this.baseMs, options.maxMs ?? REMOTE_DISABLED_COOLDOWN_MAX_MS);
    this.unreachableBaseMs = options.unreachableBaseMs ?? PEER_UNREACHABLE_BACKOFF_BASE_MS;
    this.unreachableMaxMs = Math.max(this.unreachableBaseMs, options.unreachableMaxMs ?? PEER_UNREACHABLE_BACKOFF_MAX_MS);
    this.maxPeers = Math.max(1, options.maxPeers ?? REMOTE_DISABLED_COOLDOWN_MAX_PEERS);
  }

  get size(): number {
    return this.entries.size;
  }

  shouldSkip(peer: string): boolean {
    const entry = this.entries.get(peer);
    if (!entry) return false;
    const now = this.now();
    if (entry.nextProbeAt - now > (entry.unreachable ? this.unreachableMaxMs : this.maxMs)) return false;
    return now < entry.nextProbeAt;
  }

  recordDisabled(peer: string): number {
    return this.arm(peer, false);
  }

  recordUnreachable(peer: string): number {
    return this.arm(peer, true);
  }

  private arm(peer: string, unreachable: boolean): number {
    const prev = this.entries.get(peer);
    const failures = (prev?.unreachable === unreachable ? prev.failures : 0) + 1;
    const baseMs = unreachable ? this.unreachableBaseMs : this.baseMs;
    const maxMs = unreachable ? this.unreachableMaxMs : this.maxMs;
    const delayMs = Math.min(maxMs, baseMs * 2 ** (failures - 1));
    if (prev) {
      this.entries.delete(peer);
    } else if (this.entries.size >= this.maxPeers) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(peer, { failures, nextProbeAt: this.now() + delayMs, unreachable });
    return delayMs;
  }

  notePresenceDisabled(peer: string): void {
    const existing = this.entries.get(peer);
    if (existing && !existing.unreachable) {
      const now = this.now();
      if (now < existing.nextProbeAt && existing.nextProbeAt - now <= this.maxMs) return;
      this.entries.delete(peer);
      this.entries.set(peer, {
        failures: existing.failures,
        nextProbeAt: now + Math.min(this.maxMs, this.baseMs * 2 ** Math.max(0, existing.failures - 1)),
        unreachable: false,
      });
      return;
    }
    this.recordDisabled(peer);
  }

  recordReachable(peer: string): boolean {
    return this.entries.delete(peer);
  }

  clearHostDevice(hostDeviceId: string, { includeUnreachable = true } = {}): boolean {
    let cleared = false;
    for (const [peer, entry] of this.entries) {
      if (entry.unreachable && !includeUnreachable) continue;
      if (peer !== hostDeviceId) {
        const parsed = parseSharedTaskPeer(peer);
        if (parsed?.role !== 'host' || parsed.deviceId !== hostDeviceId) continue;
      }
      this.entries.delete(peer);
      cleared = true;
    }
    return cleared;
  }

  clear(): void {
    this.entries.clear();
  }
}
