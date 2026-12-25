import { timedStallWork } from './stallWork';

export type DeviceThermalState = 'nominal' | 'fair' | 'serious' | 'critical' | 'unknown';

export interface JsHeapSnapshot {
  usedMb: number;
  heapMb: number;
  gcCount?: number;
  externalMb?: number;
}

export interface RuntimeHealthMetrics {
  thermalState?: DeviceThermalState | null;
  heap?: JsHeapSnapshot | null;
}

export interface RemoteSessionStoreSizeMetrics {
  sessionCount: number;
  messageCount: number;
  maxSessionMessageCount: number;
  subscriberCount: number;
  homeStatusSubscriberCount: number;
  previewSubscriberCount: number;
}

interface ChannelTiming {
  count: number;
  totalMs: number;
  maxMs: number;
}

type ChannelTimingRow = { channel: string } & ChannelTiming;
type ChannelCountRow = { channel: string; count: number };

const TOP_CHANNELS = 6;

let enabled = false;
let pushes = new Map<string, ChannelTiming>();
let invokes = new Map<string, number>();
type TransferCounters = { sent: number; results: number; payloadBytes: number; notModified: number; gzip: number; delta?: number };
let transfers = new Map<string, TransferCounters>();
let storeSizeSource: (() => RemoteSessionStoreSizeMetrics) | null = null;
let runtimeHealthSource: (() => RuntimeHealthMetrics | null) | null = null;

type DecodeTiming = { count: number; inflateMs: number; parseMs: number };
let decodes = new Map<string, DecodeTiming>();

const emptyGunzip = () => ({ offThread: 0, onThread: 0, onThreadMs: 0, fallbacks: 0 });
const emptyLoopLag = () => ({ maxMs: 0, over250: 0, over1000: 0 });
const emptyUiThread = () => ({ pings: 0, maxLagMs: 0, over250: 0 });
let gunzip = emptyGunzip();
let loopLag = emptyLoopLag();
let uiThread = emptyUiThread();
let presenceUpdates = 0;

export interface GcTotals { count: number; time: number; allocatedMb: number }
const emptyLoopWork = () => ({ pushCount: 0, pushMs: 0, topPush: '', topPushMs: 0, replies: 0, parseMs: 0,
  homeBuilds: 0, homeBuildMs: 0, homeRows: 0 });
let loopWork = emptyLoopWork();
let loopTotals: { gc: GcTotals | null; rowRenders: number } | null = null;

export function takeLoopWork(gc: GcTotals | null, rowRenders: number) {
  const { topPush, topPushMs, pushMs, parseMs, homeBuildMs, ...counts } = loopWork;
  const before = loopTotals;
  loopWork = emptyLoopWork();
  loopTotals = { gc, rowRenders };
  return {
    ...counts,
    pushMs: Math.round(pushMs),
    parseMs: Math.round(parseMs),
    homeBuildMs: Math.round(homeBuildMs),
    ...(topPush ? { topPush, topPushMs: Math.round(topPushMs) } : {}),
    ...(before ? { rowRenders: Math.max(0, rowRenders - before.rowRenders) } : {}),
    ...(gc && before?.gc ? {
      gcCount: gc.count - before.gc.count,
      gcTime: Math.round((gc.time - before.gc.time) * 1000) / 1000,
      allocatedMb: Math.round((gc.allocatedMb - before.gc.allocatedMb) * 10) / 10,
    } : {}),
  };
}

function resetCounters(): void {
  pushes = new Map();
  invokes = new Map();
  transfers = new Map();
  decodes = new Map();
  gunzip = emptyGunzip();
  loopLag = emptyLoopLag();
  uiThread = emptyUiThread();
  presenceUpdates = 0;
  loopWork = emptyLoopWork();
  loopTotals = null;
}

export function setJankMetricsEnabled(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  resetCounters();
}

export function jankMetricsEnabled(): boolean {
  return enabled;
}

export function recordPushHandled(channel: string, durationMs: number): void {
  if (!enabled) return;
  const entry = pushes.get(channel) ?? { count: 0, totalMs: 0, maxMs: 0 };
  entry.count += 1;
  entry.totalMs += durationMs;
  entry.maxMs = Math.max(entry.maxMs, durationMs);
  pushes.set(channel, entry);
  loopWork.pushCount++;
  loopWork.pushMs += durationMs;
  if (durationMs > loopWork.topPushMs) {
    loopWork.topPush = channel;
    loopWork.topPushMs = durationMs;
  }
}

export function timedHomeBuild<A, T>(build: (options: A) => T): (options: A) => T {
  return timedStallWork('homeBuildMs', (options: A) => {
    if (!enabled) return build(options);
    const started = performance.now();
    try {
      return build(options);
    } finally {
      loopWork.homeBuilds++;
      loopWork.homeBuildMs += performance.now() - started;
    }
  });
}

export function recordHomeRowRender(): void {
  if (enabled) loopWork.homeRows++;
}

export function recordInvokeSent(channel: string): void {
  if (!enabled) return;
  invokes.set(channel, (invokes.get(channel) ?? 0) + 1);
}

export function recordInvokeTransfer(event: { channel: string; phase: 'sent' | 'result' | 'decoded';
  payloadBytes?: number; notModified?: boolean; gzip?: boolean; delta?: boolean; inflateMs?: number; parseMs?: number }): void {
  if (!enabled) return;
  if (event.phase === 'decoded') {
    const timing = decodes.get(event.channel) ?? { count: 0, inflateMs: 0, parseMs: 0 };
    timing.count++;
    timing.inflateMs += event.inflateMs ?? 0;
    timing.parseMs += event.parseMs ?? 0;
    loopWork.replies++;
    loopWork.parseMs += event.parseMs ?? 0;
    decodes.set(event.channel, timing);
    return;
  }
  const entry = transfers.get(event.channel) ?? { sent: 0, results: 0, payloadBytes: 0, notModified: 0, gzip: 0 };
  if (event.phase === 'sent') entry.sent++;
  else {
    entry.results++;
    entry.payloadBytes += event.payloadBytes ?? 0;
    if (event.notModified) entry.notModified++;
    if (event.gzip) entry.gzip++;
    if (event.delta) entry.delta = (entry.delta ?? 0) + 1;
  }
  transfers.set(event.channel, entry);
}

const KNOWN_COLLECTIONS: ReadonlySet<string> = new Set([
  'teammates', 'bot-groups', 'plugins', 'plugin-results', 'session-import', 'companion-import',
]);
const KNOWN_ACTIONS: ReadonlySet<string> = new Set([
  'create', 'import', 'cancel', 'delete', 'archive', 'hide', 'mask-mentions', 'nickname', 'avatar',
  'transfer', 'bot-access', 'set-member-role', 'remove-member', 'enable', 'disable',
  'management:settings', 'settings:open', 'todo-update', 'todo-daily-check', 'close', 'suspend', 'answer',
]);
const KNOWN_OPS: ReadonlySet<string> = new Set(['caps', 'channels.im.list', 'channels.im.listLanes']);
const known = (set: ReadonlySet<string>, value: unknown) =>
  typeof value === 'string' && set.has(value) ? value : '?';

export function invokeMetricLabel(channel: string, args: unknown[] | undefined): string {
  if (channel !== 'maker:remote-resources:invoke') return channel;
  const request = args?.[0] as { collectionId?: unknown; actionId?: unknown; input?: { op?: unknown } } | undefined;
  const op = request?.input?.op;
  return `${channel}#${known(KNOWN_COLLECTIONS, request?.collectionId)}/${known(KNOWN_ACTIONS, request?.actionId)}`
    + (op === undefined ? '' : `/${known(KNOWN_OPS, op)}`);
}

export function recordGunzip(event: { offThread: boolean; onThreadMs?: number; fallback?: boolean }): void {
  if (!enabled) return;
  if (event.offThread) gunzip.offThread++;
  else gunzip.onThread++;
  gunzip.onThreadMs += event.onThreadMs ?? 0;
  if (event.fallback) gunzip.fallbacks++;
}

export function recordLoopLag(lagMs: number): void {
  if (!enabled) return;
  loopLag.maxMs = Math.max(loopLag.maxMs, lagMs);
  if (lagMs > 250) loopLag.over250++;
  if (lagMs > 1000) loopLag.over1000++;
}

export function recordPresenceUpdate(): void {
  if (enabled) presenceUpdates++;
}

export function recordUiThreadLag(lagMs: number): void {
  if (!enabled) return;
  uiThread.pings++;
  uiThread.maxLagMs = Math.max(uiThread.maxLagMs, lagMs);
  if (lagMs > 250) uiThread.over250++;
}

export function setRemoteSessionStoreSizeSource(
  source: () => RemoteSessionStoreSizeMetrics,
): void {
  storeSizeSource = source;
}

export function setRuntimeHealthSource(
  source: (() => RuntimeHealthMetrics | null) | null,
): void {
  runtimeHealthSource = source;
}

function topChannels<T extends { channel: string }>(
  rows: T[],
  weight: (row: T) => number,
): T[] {
  return rows
    .sort((left, right) => weight(right) - weight(left))
    .slice(0, TOP_CHANNELS);
}

export function takeJankMetrics(): {
  store: RemoteSessionStoreSizeMetrics | null;
  pushCount: number;
  pushMs: number;
  pushes: ChannelTimingRow[];
  invokeCount: number;
  invokes: ChannelCountRow[];
  relayTransfers: ({ channel: string } & TransferCounters)[];
  relayTransfersOmitted: number;
} {
  let pushCount = 0;
  let pushMs = 0;
  const pushRows: ChannelTimingRow[] = [];
  for (const [channel, entry] of pushes) {
    pushCount += entry.count;
    pushMs += entry.totalMs;
    pushRows.push({
      channel,
      count: entry.count,
      totalMs: Math.round(entry.totalMs),
      maxMs: Math.round(entry.maxMs),
    });
  }
  let invokeCount = 0;
  const invokeRows: ChannelCountRow[] = [];
  for (const [channel, count] of invokes) {
    invokeCount += count;
    invokeRows.push({ channel, count });
  }
  const snapshot = {
    store: storeSizeSource?.() ?? null,
    pushCount,
    pushMs: Math.round(pushMs),
    pushes: topChannels(pushRows, (row) => row.totalMs),
    invokeCount,
    invokes: topChannels(invokeRows, (row) => row.count),
    relayTransfers: topChannels(
      [...transfers].map(([channel, counts]) => ({ channel, ...counts })),
      (row) => row.payloadBytes,
    ),
    relayTransfersOmitted: Math.max(0, transfers.size - TOP_CHANNELS),
  };
  pushes = new Map();
  invokes = new Map();
  transfers = new Map();
  return snapshot;
}

export function takeSyncWorkMetrics() {
  let health: RuntimeHealthMetrics | null = null;
  try {
    health = runtimeHealthSource?.() ?? null;
  } catch {
    health = null;
  }
  const snapshot = {
    decodes: topChannels(
      [...decodes].map(([channel, timing]) => ({
        channel, count: timing.count, inflateMs: Math.round(timing.inflateMs), parseMs: Math.round(timing.parseMs),
      })),
      (row) => row.inflateMs + row.parseMs,
    ),
    gunzip: { ...gunzip, onThreadMs: Math.round(gunzip.onThreadMs) },
    loopLag: { ...loopLag, maxMs: Math.round(loopLag.maxMs) },
    uiThread: { ...uiThread, maxLagMs: Math.round(uiThread.maxLagMs) },
    presenceUpdates,
    ...(health?.thermalState ? { thermalState: health.thermalState } : {}),
    ...(health?.heap ? { heap: health.heap } : {}),
  };
  decodes = new Map();
  gunzip = emptyGunzip();
  loopLag = emptyLoopLag();
  uiThread = emptyUiThread();
  presenceUpdates = 0;
  return snapshot;
}
