import { stripTrailingSlashes } from './sharingOrigins.js';

export const AGENT_NET_CLOCK_OFFSET_ENABLE_MS = 30_000;
export const AGENT_NET_CLOCK_OFFSET_CLEAR_MS = 15_000;
const MAX_CLOCK_OFFSET_ENTRIES = 64;

export function normalizeAgentNetClockOffsetKey(base: string): string {
  const trimmed = stripTrailingSlashes(base.trim());
  try {
    const url = new URL(trimmed);
    const pathname = stripTrailingSlashes(url.pathname);
    return pathname && pathname !== '/' ? url.origin + pathname : url.origin;
  } catch {
    return trimmed;
  }
}

export function extractDateHeader(
  headers?: { get?(name: string): string | null } | Record<string, string | string[] | undefined> | null,
): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(name: string): string | null }).get('date');
    return typeof value === 'string' && value.trim() ? value : null;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const raw = record.date ?? record.Date;
  if (typeof raw === 'string' && raw.trim()) return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) return raw[0];
  return null;
}

export class AgentNetClockOffsetStore {
  private readonly offsets = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  size(): number {
    return this.offsets.size;
  }

  offsetMs(base: string): number {
    const key = normalizeAgentNetClockOffsetKey(base);
    const existing = this.offsets.get(key);
    if (existing === undefined) return 0;
    this.offsets.delete(key);
    this.offsets.set(key, existing);
    return existing;
  }

  proofNow(base: string, now = this.now()): number {
    return now + this.offsetMs(base);
  }

  hasDiverged(base: string, signedOffsetMs: number): boolean {
    return Math.abs(this.offsetMs(base) - signedOffsetMs) > AGENT_NET_CLOCK_OFFSET_CLEAR_MS;
  }

  seed(base: string, offsetMs: number): void {
    if (!Number.isFinite(offsetMs)) return;
    const key = normalizeAgentNetClockOffsetKey(base);
    const normalized = Math.trunc(offsetMs);
    if (normalized === 0) {
      this.offsets.delete(key);
      return;
    }
    this.write(key, normalized);
  }

  syncFromDateHeader(
    base: string,
    rawDate: string | null | undefined,
    signedOffsetMs?: number,
    now = this.now(),
  ): boolean {
    const current = this.offsetMs(base);
    const baseline = signedOffsetMs ?? current;
    if (!rawDate) return Math.abs(current - baseline) > AGENT_NET_CLOCK_OFFSET_CLEAR_MS;
    const serverMs = Date.parse(rawDate);
    if (!Number.isFinite(serverMs) || serverMs <= 0) {
      return Math.abs(current - baseline) > AGENT_NET_CLOCK_OFFSET_CLEAR_MS;
    }
    const delta = Math.trunc(serverMs - now);
    const absDelta = Math.abs(delta);
    let nextOffset: number;
    if (absDelta > AGENT_NET_CLOCK_OFFSET_ENABLE_MS) {
      nextOffset = delta;
    } else if (absDelta <= AGENT_NET_CLOCK_OFFSET_CLEAR_MS) {
      nextOffset = 0;
    } else {
      nextOffset = Math.abs(delta - current) > AGENT_NET_CLOCK_OFFSET_CLEAR_MS ? 0 : current;
    }
    const key = normalizeAgentNetClockOffsetKey(base);
    if (nextOffset === 0) {
      this.offsets.delete(key);
    } else {
      this.write(key, nextOffset);
    }
    return Math.abs(nextOffset - baseline) > AGENT_NET_CLOCK_OFFSET_CLEAR_MS;
  }

  clear(): void {
    this.offsets.clear();
  }

  private write(key: string, offsetMs: number): void {
    if (this.offsets.has(key)) {
      this.offsets.delete(key);
    } else if (this.offsets.size >= MAX_CLOCK_OFFSET_ENTRIES) {
      const oldest = this.offsets.keys().next().value;
      if (oldest !== undefined) this.offsets.delete(oldest);
    }
    this.offsets.set(key, offsetMs);
  }
}

export const sharedAgentNetClockOffsets = new AgentNetClockOffsetStore();

export function agentNetClockOffsetMs(base: string): number {
  return sharedAgentNetClockOffsets.offsetMs(base);
}

export function agentNetProofNow(base: string, now = Date.now()): number {
  return sharedAgentNetClockOffsets.proofNow(base, now);
}

export function syncAgentNetClockOffset(
  base: string,
  rawDate: string | null | undefined,
  signedOffsetMs?: number,
  now = Date.now(),
): boolean {
  return sharedAgentNetClockOffsets.syncFromDateHeader(base, rawDate, signedOffsetMs, now);
}

export function seedAgentNetClockOffset(base: string, offsetMs: number): void {
  sharedAgentNetClockOffsets.seed(base, offsetMs);
}

export function resetAgentNetClockOffsets(): void {
  sharedAgentNetClockOffsets.clear();
}
