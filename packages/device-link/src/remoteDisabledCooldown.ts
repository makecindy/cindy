import { parseSharedTaskPeer } from './sharedTaskPeer.js';

export const REMOTE_DISABLED_COOLDOWN_BASE_MS = 5 * 60_000;
export const REMOTE_DISABLED_COOLDOWN_MAX_MS = 30 * 60_000;
export const REMOTE_DISABLED_COOLDOWN_MAX_PEERS = 256;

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

export function isRemoteDisabledError(error: unknown): boolean {
  if (typeof error === 'string') {
    return REMOTE_DISABLED_MESSAGE_RE.test(error);
  }
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && REMOTE_DISABLED_CODES.has(code)) return true;
  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && REMOTE_DISABLED_MESSAGE_RE.test(message);
}

export function isDeterministicRemoteRefusalError(error: unknown): boolean {
  if (typeof error === 'string') {
    return DETERMINISTIC_REMOTE_REFUSAL_MESSAGE_RE.test(error);
  }
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && DETERMINISTIC_REMOTE_REFUSAL_CODES.has(code)) return true;
  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && DETERMINISTIC_REMOTE_REFUSAL_MESSAGE_RE.test(message);
}

interface CooldownEntry {
  failures: number;
  nextProbeAt: number;
}

export interface RemoteDisabledPeerCooldownOptions {
  now?: () => number;
  baseMs?: number;
  maxMs?: number;
  maxPeers?: number;
}

export class RemoteDisabledPeerCooldown {
  private readonly now: () => number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly maxPeers: number;
  private readonly entries = new Map<string, CooldownEntry>();

  constructor(options: RemoteDisabledPeerCooldownOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.baseMs = options.baseMs ?? REMOTE_DISABLED_COOLDOWN_BASE_MS;
    this.maxMs = Math.max(this.baseMs, options.maxMs ?? REMOTE_DISABLED_COOLDOWN_MAX_MS);
    this.maxPeers = Math.max(1, options.maxPeers ?? REMOTE_DISABLED_COOLDOWN_MAX_PEERS);
  }

  get size(): number {
    return this.entries.size;
  }

  shouldSkip(peer: string): boolean {
    const entry = this.entries.get(peer);
    if (!entry) return false;
    const now = this.now();
    if (entry.nextProbeAt - now > this.maxMs) return false;
    return now < entry.nextProbeAt;
  }

  recordDisabled(peer: string): number {
    const prev = this.entries.get(peer);
    const failures = (prev?.failures ?? 0) + 1;
    const delayMs = Math.min(this.maxMs, this.baseMs * 2 ** (failures - 1));
    if (prev) {
      this.entries.delete(peer);
    } else if (this.entries.size >= this.maxPeers) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(peer, { failures, nextProbeAt: this.now() + delayMs });
    return delayMs;
  }

  notePresenceDisabled(peer: string): void {
    const existing = this.entries.get(peer);
    if (existing) {
      const now = this.now();
      if (now < existing.nextProbeAt && existing.nextProbeAt - now <= this.maxMs) return;
      this.entries.delete(peer);
      this.entries.set(peer, {
        failures: existing.failures,
        nextProbeAt: now + Math.min(this.maxMs, this.baseMs * 2 ** Math.max(0, existing.failures - 1)),
      });
      return;
    }
    this.recordDisabled(peer);
  }

  recordReachable(peer: string): boolean {
    return this.entries.delete(peer);
  }

  clearHostDevice(hostDeviceId: string): boolean {
    let cleared = this.entries.delete(hostDeviceId);
    for (const peer of [...this.entries.keys()]) {
      const parsed = parseSharedTaskPeer(peer);
      if (parsed?.role === 'host' && parsed.deviceId === hostDeviceId) {
        this.entries.delete(peer);
        cleared = true;
      }
    }
    return cleared;
  }

  clear(): void {
    this.entries.clear();
  }
}
