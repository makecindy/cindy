import {
  PR_REFS_CHANGED_CHANNEL,
  ENGINE_MCP_AUTH_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  type PushOwnerStamp,
} from '@cindy/device-link';
import { PushStagePacer, isTransientPushError } from './pushStagePacer';

function prStatusPushKey(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const { owner, repo, prNumber, provider, host } = payload;
  if (
    typeof owner !== 'string' || !owner
    || typeof repo !== 'string' || !repo
    || typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber <= 0
  ) {
    return null;
  }
  const normalizedProvider = provider === 'gitlab'
    ? 'gitlab'
    : provider === undefined || provider === 'github'
      ? 'github'
      : null;
  if (!normalizedProvider) return null;
  const normalizedHost = host === undefined
    ? 'github.com'
    : typeof host === 'string' && host
      ? host.toLowerCase()
      : null;
  if (!normalizedHost) return null;
  return `${normalizedProvider}:${normalizedHost}/${owner.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`;
}

export function latestStatePushKey(channel: string, payload: unknown): string | null {
  switch (channel) {
    case 'maker:schedule:event': {
      const type = isRecord(payload) ? payload.type : undefined;
      if (type === 'runtime-state') return `${channel}#runtime-state`;
      if (type === 'silenced' || type === 'notified') {
        const scheduleId = isRecord(payload) && typeof payload.scheduleId === 'string'
          ? payload.scheduleId.trim()
          : '';
        return scheduleId ? `${channel}#notice#${scheduleId}` : `${channel}#notice`;
      }
      return null;
    }
    case PR_STATUS_CHANGED_CHANNEL: {
      const key = prStatusPushKey(payload);
      return key ? `${channel}#${key}` : null;
    }
    case ENGINE_MCP_AUTH_CHANGED_CHANNEL:
      return channel;
    case PR_REFS_CHANGED_CHANNEL:
    case 'usage:session-tokens-changed':
    case 'usage:session-spend-changed': {
      const sessionId = isRecord(payload) ? payload.sessionId : undefined;
      return typeof sessionId === 'string' && sessionId ? `${channel}#${sessionId}` : null;
    }
    case 'usage:claude-subscription-changed':
    case 'usage:codex-account-changed':
    case 'usage:claude-account-changed':
    case 'usage:xai-subscription-changed':
    case 'usage:xai-rate-limit-changed':
      return channel;
    case 'usage:codex-provider-account-changed':
    case 'usage:subscription-provider-account-changed':
    case 'usage:xai-provider-rate-limit-changed': {
      const providerId = isRecord(payload) ? payload.providerId : undefined;
      return typeof providerId === 'string' && providerId ? `${channel}#${providerId}` : null;
    }
    default:
      return null;
  }
}

export interface LatestStatePush {
  channel: string;
  payload: unknown;
  ownerStamp?: PushOwnerStamp;
  isCurrent?: () => boolean;
  bytes?: number;
}

export interface LatestStatePushLimits {
  maxKeys?: number;
  maxBytes?: number;
}

export const LATEST_STATE_PUSH_DELAY_MS = 250;
const LATEST_STATE_PUSH_DRAIN_BATCH = 8;
const LATEST_STATE_PUSH_DEFAULT_MAX_KEYS = 512;

export class LatestStatePushStage {
  private readonly pending = new Map<string, LatestStatePush>();
  private readonly pacer: PushStagePacer;
  private readonly maxKeys: number;
  private readonly maxBytes: number | undefined;
  private totalBytes = 0;

  constructor(
    readonly ownerStamp: PushOwnerStamp | undefined,
    private readonly writable: () => boolean,
    private readonly send: (item: LatestStatePush, isCurrent: () => boolean) => Promise<void>,
    private readonly failed: (item: LatestStatePush, error: unknown) => void,
    canParkOnStall: () => boolean = () => true,
    limits?: LatestStatePushLimits,
  ) {
    this.maxKeys = limits?.maxKeys ?? LATEST_STATE_PUSH_DEFAULT_MAX_KEYS;
    this.maxBytes = limits?.maxBytes;
    this.pacer = new PushStagePacer(
      LATEST_STATE_PUSH_DELAY_MS,
      LATEST_STATE_PUSH_DELAY_MS,
      () => this.pending.size > 0,
      writable,
      () => this.drain(),
      canParkOnStall,
    );
  }

  enqueue(key: string, item: LatestStatePush): void {
    if (this.pacer.isDisposed) return;
    const itemBytes = Math.max(0, item.bytes ?? 0);
    if (this.maxBytes !== undefined && itemBytes > this.maxBytes) return;
    const existing = this.pending.get(key);
    if (existing) {
      this.pending.delete(key);
      this.totalBytes -= Math.max(0, existing.bytes ?? 0);
    }
    while (
      this.pending.size > 0
      && (this.pending.size >= this.maxKeys
        || (this.maxBytes !== undefined && this.totalBytes + itemBytes > this.maxBytes))
    ) {
      const oldest = this.pending.entries().next().value;
      if (!oldest) break;
      this.pending.delete(oldest[0]);
      this.totalBytes -= Math.max(0, oldest[1].bytes ?? 0);
    }
    this.pending.set(key, item);
    this.totalBytes += itemBytes;
    this.pacer.onEnqueue();
  }

  peek(key: string): LatestStatePush | undefined {
    return this.pending.get(key);
  }

  delete(key: string): boolean {
    const existing = this.pending.get(key);
    if (!existing) return false;
    this.pending.delete(key);
    this.totalBytes -= Math.max(0, existing.bytes ?? 0);
    if (this.pending.size === 0) {
      this.pacer.onEmpty();
    }
    return true;
  }

  nudge(): void {
    this.pacer.nudge();
  }

  get size(): number {
    return this.pending.size;
  }

  hasCurrentItem(): boolean {
    for (const item of this.pending.values()) {
      if (!item.isCurrent || item.isCurrent()) return true;
    }
    return false;
  }

  get byteSize(): number {
    return this.totalBytes;
  }

  get hasActiveTimer(): boolean {
    return this.pacer.hasActiveTimer;
  }

  dispose(): void {
    this.pacer.dispose();
    this.pending.clear();
    this.totalBytes = 0;
  }

  private async drain(): Promise<void> {
    if (!this.pacer.beginDrain()) return;
    let sentCount = 0;
    try {
      while (sentCount < LATEST_STATE_PUSH_DRAIN_BATCH && this.pending.size > 0) {
        if (this.pacer.isDisposed || !this.writable()) break;
        const [key, item] = this.pending.entries().next().value!;
        if (item.isCurrent && !item.isCurrent()) {
          this.pending.delete(key);
          this.totalBytes -= Math.max(0, item.bytes ?? 0);
          continue;
        }
        const isCurrent = () => !this.pacer.isDisposed
          && this.pending.get(key) === item
          && (!item.isCurrent || item.isCurrent());
        try {
          await this.send(item, isCurrent);
        } catch (error) {
          if (isTransientPushError(error)) break;
          this.failed(item, error);
        }
        if (this.pending.get(key) === item) {
          this.pending.delete(key);
          this.totalBytes -= Math.max(0, item.bytes ?? 0);
          sentCount += 1;
        }
      }
    } finally {
      this.pacer.finishDrain(sentCount);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
