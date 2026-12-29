import { createHmac, randomBytes } from 'node:crypto';
import { REMOTE_INVOKE_ALLOWLIST, diagnosticResourceCollection } from '@cindy/device-link';
import type { DeviceLinkIpcDeps } from './ipc';
import { isDeviceLinkDiagnosticCode, localGuardDiagnosticCode, recordSyncDiagnostic } from '../log-upload/diagnosticSink';
import { metadataScopeChangeCode } from './providerMetadataContinuity.js';

function localThrowCode(error: unknown, code: unknown): string | undefined {
  return metadataScopeChangeCode(error)
    ?? localGuardDiagnosticCode(code)
    ?? (error instanceof Error ? localGuardDiagnosticCode(/^\[([A-Z_]+)\]/.exec(error.message.slice(0, 96))?.[1]) : undefined);
}

function errorCode(error: unknown, thrownLocally: boolean): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && isDeviceLinkDiagnosticCode(code)) return code;
  if (error instanceof Error && error.message.startsWith('[DEVICE_LINK_NOT_CONNECTED]')) {
    return 'MAPPED_NOT_CONNECTED';
  }
  return (thrownLocally ? localThrowCode(error, code) : undefined) ?? 'UNKNOWN';
}

type Operation = 'open-link' | 'invoke' | 'subscribe' | 'unsubscribe';
interface Bucket {
  windowId: number;
  peer: string;
  operation: Operation;
  channel: string;
  kind?: string;
  code: string;
  completed: number;
}

export type DeviceLinkIpcDiagnosticsLevel = 'info' | 'debug';

const MAX_OK_CHANNELS = 8;

export interface DeviceLinkIpcFailure {
  operation: Operation;
  channel: string;
  kind?: string;
  code: string;
  peer: string;
  rawError?: string;
}

function recordStructuredSyncFailure(failure: DeviceLinkIpcFailure): void {
  recordSyncDiagnostic({
    operation: failure.operation,
    channel: failure.channel,
    kind: failure.kind,
    code: failure.code,
    rawError: failure.rawError,
    peerId: failure.peer,
  });
}

function rawErrorText(error: unknown): string | undefined {
  if (typeof error === 'string') return error.slice(0, 512);
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message.slice(0, 512);
  }
  return undefined;
}

interface FailureFacts { code: string; rawError?: string }

function describeFailure(error: unknown, thrownLocally: boolean): FailureFacts {
  try {
    return { code: errorCode(error, thrownLocally), rawError: rawErrorText(error) };
  } catch {
    return { code: 'UNKNOWN' };
  }
}

function describeResult(result: unknown): FailureFacts {
  try {
    if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== false) return { code: 'OK' };
    return describeFailure('error' in result ? result.error : undefined, false);
  } catch {
    return { code: 'UNKNOWN' };
  }
}

export function createDeviceLinkIpcDiagnostics(
  emit: (event: string, fields: Record<string, unknown>, level?: DeviceLinkIpcDiagnosticsLevel) => void,
  onFailure: ((failure: DeviceLinkIpcFailure) => void) | null = recordStructuredSyncFailure,
) {
  const salt = randomBytes(32);
  const buckets = new Map<string, Bucket>();
  const maxBuckets = 64;
  let overflowCompleted = 0;
  let overflowFailures = 0;
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function safeEmit(
    event: string, fields: Record<string, unknown>, level: DeviceLinkIpcDiagnosticsLevel = 'info',
  ): void {
    try {
      if (level === 'debug') emit(event, fields, 'debug');
      else emit(event, fields);
    } catch {
    }
  }

  function flush(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const elapsedMs = Date.now() - startedAt;
    let failingBuckets = 0;
    let okBuckets = 0;
    let okCompleted = 0;
    const okChannels = new Map<string, number>();
    for (const bucket of buckets.values()) {
      if (bucket.code !== 'OK') {
        failingBuckets++;
        safeEmit('transport summary', { ...bucket, elapsedMs });
        continue;
      }
      okBuckets++;
      okCompleted += bucket.completed;
      okChannels.set(bucket.channel, (okChannels.get(bucket.channel) ?? 0) + bucket.completed);
    }
    if (okBuckets) {
      const ranked = [...okChannels].sort((a, b) => b[1] - a[1]);
      safeEmit('transport summary ok', {
        buckets: okBuckets,
        completed: okCompleted,
        channels: Object.fromEntries(ranked.slice(0, MAX_OK_CHANNELS)),
        ...(ranked.length > MAX_OK_CHANNELS ? { channelsOmitted: ranked.length - MAX_OK_CHANNELS } : {}),
        elapsedMs,
      }, failingBuckets || overflowFailures ? 'info' : 'debug');
    }
    if (overflowCompleted)
      safeEmit('transport summary overflow', { overflowCompleted, overflowFailures, elapsedMs },
        overflowFailures ? 'info' : 'debug');
    buckets.clear();
    overflowCompleted = 0;
    overflowFailures = 0;
  }

  function record(
    windowId: number,
    deviceId: string,
    operation: Operation,
    channel: string,
    code: string,
    rawError?: string,
    args?: unknown[],
  ): void {
    if (!timer) {
      startedAt = Date.now();
      timer = setTimeout(flush, 30_000);
      timer.unref?.();
    }
    const peer = createHmac('sha256', salt).update(deviceId).digest('hex').slice(0, 16);
    const safeChannel =
      operation === 'invoke'
        ? REMOTE_INVOKE_ALLOWLIST.has(channel)
          ? channel
          : 'UNKNOWN'
        : operation;
    const kind = code !== 'OK' && operation === 'invoke' && args
      ? diagnosticResourceCollection({ channel: safeChannel, args }) : undefined;
    const key = JSON.stringify([windowId, peer, operation, safeChannel, kind, code]);
    const existing = buckets.get(key);
    if (existing) {
      existing.completed++;
      return;
    }
    if (buckets.size >= maxBuckets) {
      overflowCompleted++;
      if (code !== 'OK') overflowFailures++;
      return;
    }
    const bucket: Bucket = { windowId, peer, operation, channel: safeChannel, ...(kind ? { kind } : {}), code, completed: 1 };
    buckets.set(key, bucket);
    if (code !== 'OK') {
      safeEmit('transport first failure', { ...bucket });
      notifyFailure({ operation, channel: safeChannel, ...(kind ? { kind } : {}), code, peer, rawError });
    }
  }

  function notifyFailure(failure: DeviceLinkIpcFailure): void {
    try {
      onFailure?.(failure);
    } catch {
      return;
    }
  }

  async function observe<T>(
    windowId: number,
    deviceId: string,
    operation: Operation,
    channel: string,
    call: () => Promise<T>,
    args?: unknown[],
  ): Promise<T> {
    let facts: FailureFacts = { code: 'OK' };
    try {
      const result = await call();
      facts = describeResult(result);
      return result;
    } catch (error) {
      facts = describeFailure(error, true);
      throw error;
    } finally {
      try {
        record(windowId, deviceId, operation, channel, facts.code, facts.rawError, args);
      } catch {
      }
    }
  }

  return {
    flush,
    forWindow(deps: DeviceLinkIpcDeps, windowId: number): DeviceLinkIpcDeps {
      return {
        ...deps,
        openLink: (peer) => observe(windowId, peer, 'open-link', '', () => deps.openLink(peer)),
        invoke: (peer, channel, args, options) =>
          observe(windowId, peer, 'invoke', channel, () => deps.invoke(peer, channel, args, { ...options, diagnosticSource: 'renderer' }), args),
        subscribe: (peer, topics) =>
          observe(windowId, peer, 'subscribe', '', () => deps.subscribe(peer, topics)),
        unsubscribe: (peer, topics) =>
          observe(windowId, peer, 'unsubscribe', '', () => deps.unsubscribe(peer, topics)),
      };
    },
  };
}
