import {
  HOST_TASK_ACTIVITY_COMPANION_JPEG_MAX,
  TASK_ACTIVITY_SNAPSHOT,
  type DeviceView,
  type ForegroundHostTaskActivity,
  type HostTaskActivityCompanion,
} from '@cindy/device-link';
import { mobileDebugLog } from '../debug/mobileDebugLog';
import type { AgentActivityState } from './agentActivity';

type Status = AgentActivityState['status'];
type OngoingStatus = 'attention' | 'running';
const rank: Record<Status, number> = { attention: 0, completed: 1, error: 1, running: 2 };
const ongoingRank: Record<OngoingStatus, number> = { attention: 0, running: 1 };
const listeners = new Set<(device: string, value: unknown) => void>();

export function receiveHostTaskActivity(device: string, value: unknown) {
  for (const listener of listeners) listener(device, value);
}

function parseOngoingSelected(
  candidate: unknown,
  waitingCount: number,
  runningCount: number,
): ForegroundHostTaskActivity['ongoingSelected'] {
  if (!candidate || typeof candidate !== 'object' || (!waitingCount && !runningCount)) return undefined;
  const item = candidate as Record<string, unknown>;
  if (
    typeof item.sessionId !== 'string' || !item.sessionId || item.sessionId.length > 256
    || typeof item.title !== 'string' || [...item.title].length > 100
    || (item.status !== 'attention' && item.status !== 'running')
  ) return undefined;
  if (waitingCount > 0 && item.status !== 'attention') return undefined;
  if (waitingCount === 0 && item.status !== 'running') return undefined;
  return { sessionId: item.sessionId, title: item.title, status: item.status };
}

function parseReport(value: unknown): ForegroundHostTaskActivity | null {
  if (!value || typeof value !== 'object') return null;
  const report = value as ForegroundHostTaskActivity;
  const { waitingCount, unreadCount, runningCount, selected } = report;
  const counts = [waitingCount, unreadCount, runningCount];
  if (report.schemaVersion !== 1 || !Number.isSafeInteger(report.revision) || report.revision < 1
    || !counts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000)) return null;
  if (!waitingCount && !unreadCount && !runningCount) return selected === null ? report : null;
  if (!selected || typeof selected.sessionId !== 'string' || !selected.sessionId || selected.sessionId.length > 256
    || typeof selected.title !== 'string' || [...selected.title].length > 100
    || !Object.hasOwn(rank, selected.status)
    || rank[selected.status] !== (waitingCount ? 0 : unreadCount ? 1 : 2)) return null;
  const ongoingSelected = parseOngoingSelected(report.ongoingSelected, waitingCount, runningCount);
  return { ...report, ongoingSelected };
}

function parseCompanion(value: unknown, status: Status): HostTaskActivityCompanion | undefined {
  if (status === 'running' || !value || typeof value !== 'object') return undefined;
  const { hue, glyph, glyphIsInitial, imageJpeg } = value as Record<string, unknown>;
  if (typeof hue !== 'string' || !/^[a-z]{1,16}$/.test(hue)
    || typeof glyph !== 'string' || !glyph || glyph.length > 32
    || typeof glyphIsInitial !== 'boolean') return undefined;
  const image = typeof imageJpeg === 'string' && imageJpeg.length <= HOST_TASK_ACTIVITY_COMPANION_JPEG_MAX
    && /^[A-Za-z0-9+/]+={0,2}$/.test(imageJpeg) ? imageJpeg : undefined;
  return { hue, glyph, glyphIsInitial, ...(image ? { imageJpeg: image } : {}) };
}

export interface ForegroundActivitySource {
  readDeviceList(): Promise<{ devices: DeviceView[]; stale?: boolean }>;
  subscribe(owner: string, device: string, topics: string[]): Promise<void>;
  unsubscribe(owner: string, device: string, topics: string[]): Promise<void>;
  invoke(device: string, channel: string, args: unknown[], options: { noResultCache: boolean; preSend(): void }): Promise<unknown>;
  getPresenceAvailability(device: string): boolean | null;
  getSubscriptionIdentity?(device: string, topics: readonly ['sessions']): number | null;
}

let nextOwner = 0;
export const FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS = 2_500;
export const FOREGROUND_ACTIVITY_REUSE_MS = 150_000;
export const FOREGROUND_ACTIVITY_RETRY_DELAYS_MS = [2_000, 5_000, 15_000];
export const FOREGROUND_ACTIVITY_SLOW_RETRY_MS = 60_000;
const DIAGNOSTIC_INTERVAL_MS = 60_000;
type RetainedPeer = { report: ForegroundHostTaskActivity; observedAt: number; staleSince: number };
const retained = { key: undefined as string | undefined, peers: new Map<string, RetainedPeer>(), writtenObservedAt: 0 };

function isUnsupportedQuery(error: unknown) {
  const { code, message } = Object(error) as { code?: unknown; message?: unknown };
  return code === 'CHANNEL_NOT_ALLOWED'
    || ((code === undefined || code === 'IPC_ERROR') && typeof message === 'string' && message.startsWith('[NOT_FOUND]'));
}

export function forgetForegroundTaskActivity() {
  retained.key = undefined;
  retained.peers.clear();
  retained.writtenObservedAt = 0;
}

export function startForegroundTaskActivity(source: ForegroundActivitySource, options: {
  active(): boolean;
  labels: Record<Status, string>;
  staleDetail: string;
  url(device: string, session: string): string;
  rootUrl?: string;
  ongoingOnly?: boolean;
  memoryKey?: string;
  write(state: AgentActivityState | null, observedAt: number): void;
}) {
  const owner = 'live-activity-' + ++nextOwner;
  let disposed = false;
  let devices: DeviceView[] = [];
  const peers = new Map<string, {
    report: ForegroundHostTaskActivity | null;
    subscription: number | null;
    observedAt: number;
    verified: boolean;
    staleSince?: number;
    unsupported?: number;
    reading: boolean;
    attempts: number;
    attemptIdentity: number | null;
    retry?: ReturnType<typeof setTimeout>;
  }>();
  const active = () => !disposed && options.active();
  let previous: string | undefined;
  let lastWrittenStatus: Status | null | undefined;
  if (options.memoryKey && options.memoryKey !== retained.key) {
    forgetForegroundTaskActivity();
    retained.key = options.memoryKey;
  }
  const memory = options.memoryKey ? retained : undefined;
  let lastWrittenObservedAt = memory?.writtenObservedAt ?? 0;
  const isFresh = (device: string, peer: { verified: boolean; report: unknown; subscription: number | null }) =>
    peer.verified && !!peer.report && peer.subscription != null
    && peer.subscription === source.getSubscriptionIdentity?.(device, ['sessions']);
  let lastWriteAt = -Infinity;
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
  const notedAt = new Map<string, number>();

  const note = (event: 'foreground activity held' | 'foreground activity read failed', reason: string, count: number) => {
    const key = event + reason;
    const now = Date.now();
    if (now - (notedAt.get(key) ?? -Infinity) < DIAGNOSTIC_INTERVAL_MS) return;
    notedAt.set(key, now);
    mobileDebugLog('warn', 'device-link', event, { reason, count });
  };

  function retry(device: string) {
    const peer = peers.get(device);
    if (!peer || !active() || peer.retry !== undefined || peer.reading) return;
    const identity = source.getSubscriptionIdentity?.(device, ['sessions']) ?? null;
    if (identity !== peer.attemptIdentity) {
      peer.attemptIdentity = identity;
      peer.attempts = 0;
    }
    const delay = FOREGROUND_ACTIVITY_RETRY_DELAYS_MS[peer.attempts] ?? FOREGROUND_ACTIVITY_SLOW_RETRY_MS;
    peer.attempts += 1;
    peer.retry = setTimeout(() => {
      peer.retry = undefined;
      void connect(device, readGeneration, false);
    }, delay);
  }

  const clearCoalesceTimer = () => {
    if (coalesceTimer !== undefined) {
      clearTimeout(coalesceTimer);
      coalesceTimer = undefined;
    }
  };

  function publish() {
    if (!active() || !peers.size) return;
    const now = Date.now();
    let freshObservedAt = 0;
    let staleObservedAt = Infinity;
    let missing = 0;
    let stale = 0;
    let offline = 0;
    let participants = 0;
    let count = 0;
    let runningCount = 0;
    let attentionCount = 0;
    let selected: (NonNullable<ForegroundHostTaskActivity['selected']> & { device: string }) | undefined;
    let ongoingSelected: (NonNullable<ForegroundHostTaskActivity['ongoingSelected']> & { device: string; companion?: HostTaskActivityCompanion }) | undefined;
    for (const [device, peer] of peers) {
      if (source.getPresenceAvailability(device) === false) {
        peer.report = null;
        peer.verified = false;
        offline += 1;
        continue;
      }
      if (peer.unsupported !== undefined) {
        if (peer.unsupported === source.getSubscriptionIdentity?.(device, ['sessions'])) continue;
        peer.unsupported = undefined;
        if (peer.retry !== undefined) clearTimeout(peer.retry);
        peer.retry = undefined;
      }
      if (isFresh(device, peer)) {
        peer.staleSince = undefined;
        freshObservedAt = Math.max(freshObservedAt, peer.observedAt);
      } else {
        retry(device);
        peer.staleSince ??= now;
        if (!peer.report || now - peer.staleSince > FOREGROUND_ACTIVITY_REUSE_MS) {
          missing += 1;
          continue;
        }
        stale += 1;
        staleObservedAt = Math.min(staleObservedAt, peer.observedAt);
      }
      if (!peer.report) continue;
      participants += 1;
      const { waitingCount, unreadCount, runningCount: running, selected: top, ongoingSelected: topOngoing } = peer.report;
      count += options.ongoingOnly ? waitingCount + running : waitingCount + unreadCount + running;
      runningCount += running;
      attentionCount += waitingCount;
      if (top && (!selected || rank[top.status] < rank[selected.status])) selected = { ...top, device };
      const ongoingCandidate = top && (top.status === 'attention' || top.status === 'running')
        ? { sessionId: top.sessionId, title: top.title, status: top.status, companion: top.companion }
        : topOngoing ?? null;
      if (ongoingCandidate && (!ongoingSelected || ongoingRank[ongoingCandidate.status] < ongoingRank[ongoingSelected.status])) {
        ongoingSelected = { ...ongoingCandidate, device };
      }
    }
    if (missing) {
      note('foreground activity held', 'unverified', missing);
      return;
    }
    if (!participants) return;
    const hasSelected = options.ongoingOnly ? runningCount + attentionCount > 0 : Boolean(selected);
    if (!hasSelected && (offline || devices.some(device => device.remoteControlEnabled && !peers.has(device.deviceId)))) return;
    const observedAt = stale ? Math.max(lastWrittenObservedAt, staleObservedAt) : freshObservedAt;
    let state: AgentActivityState | null;
    if (options.ongoingOnly) {
      if (runningCount + attentionCount === 0) {
        state = null;
      } else if (ongoingSelected) {
        const companion = parseCompanion(ongoingSelected.companion, ongoingSelected.status);
        state = {
          status: ongoingSelected.status,
          title: ongoingSelected.title,
          detail: options.labels[ongoingSelected.status],
          count,
          runningCount,
          attentionCount,
          staleDetail: options.staleDetail,
          url: options.url(ongoingSelected.device, ongoingSelected.sessionId),
          labels: { attention: options.labels.attention, running: options.labels.running, stale: options.staleDetail },
          ...(companion ? { companion } : {}),
        };
      } else {
        const fallbackStatus: OngoingStatus = attentionCount > 0 ? 'attention' : 'running';
        state = {
          status: fallbackStatus,
          title: options.labels[fallbackStatus],
          detail: options.labels[fallbackStatus],
          count,
          runningCount,
          attentionCount,
          staleDetail: options.staleDetail,
          url: options.rootUrl ?? '',
          labels: { attention: options.labels.attention, running: options.labels.running, stale: options.staleDetail },
        };
      }
    } else {
      const companion = selected ? parseCompanion(selected.companion, selected.status) : undefined;
      state = selected ? {
        status: selected.status, title: selected.title, detail: options.labels[selected.status],
        count, runningCount, attentionCount, staleDetail: options.staleDetail,
        url: options.url(selected.device, selected.sessionId),
        ...(companion ? { companion } : {}),
      } : null;
    }
    const key = JSON.stringify([state, stale > 0]);
    if (key === previous) {
      clearCoalesceTimer();
      return;
    }
    const nextStatus: Status | null = state ? state.status : null;
    const urgent = lastWrittenStatus === undefined || nextStatus === null || nextStatus === 'attention' || nextStatus !== lastWrittenStatus;
    const elapsed = Date.now() - lastWriteAt;
    if (!urgent && elapsed < FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS) {
      coalesceTimer ??= setTimeout(() => {
        coalesceTimer = undefined;
        publish();
      }, FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS - elapsed);
      return;
    }
    clearCoalesceTimer();
    previous = key;
    lastWrittenStatus = nextStatus;
    lastWrittenObservedAt = observedAt;
    lastWriteAt = Date.now();
    options.write(state, observedAt);
  }

  function receive(device: string, value: unknown, observedAt = Date.now()) {
    const peer = peers.get(device);
    const identity = source.getSubscriptionIdentity?.(device, ['sessions']);
    if (!active() || !peer || identity == null) return;
    const report = parseReport(value);
    if (report && peer.subscription === identity && peer.report && (report.revision < peer.report.revision
      || (report.revision === peer.report.revision && observedAt < peer.observedAt))) return;
    if (!report) {
      if (isFresh(device, peer)) peer.staleSince = Date.now();
      peer.verified = false;
      note('foreground activity read failed', 'invalid', peer.attempts);
      publish();
      return;
    }
    peer.verified = true;
    peer.subscription = identity;
    peer.report = report;
    peer.observedAt = observedAt;
    peer.staleSince = undefined;
    peer.unsupported = undefined;
    peer.attempts = 0;
    if (peer.retry !== undefined) clearTimeout(peer.retry);
    peer.retry = undefined;
    publish();
  }
  let readGeneration = 0;
  async function readPeer(device: string, generation: number) {
    const subscription = source.getSubscriptionIdentity?.(device, ['sessions']);
    if (!active()) return;
    if (subscription == null) {
      retry(device);
      return;
    }
    const current = () => active() && generation === readGeneration
      && subscription === source.getSubscriptionIdentity?.(device, ['sessions']);
    const started = Date.now();
    const peer = peers.get(device);
    if (peer) peer.reading = true;
    try {
      const report = await source.invoke(device, TASK_ACTIVITY_SNAPSHOT, [], {
        noResultCache: true,
        preSend() {
          if (!current()) throw new Error('Foreground activity read superseded');
        },
      });
      if (peer) peer.reading = false;
      if (current()) receive(device, report, started);
    } catch (error) {
      if (peer) peer.reading = false;
      if (!current()) return;
      if (peer && !peer.report && isUnsupportedQuery(error)) {
        peer.unsupported = subscription;
        peer.verified = false;
        peer.attemptIdentity = subscription;
        peer.attempts = FOREGROUND_ACTIVITY_RETRY_DELAYS_MS.length;
        retry(device);
        note('foreground activity read failed', 'unsupported', [...peers.values()].filter(row => row.unsupported !== undefined).length);
        publish();
        return;
      }
      note('foreground activity read failed', 'request', peer?.attempts ?? 0);
      retry(device);
    }
  }

  async function connect(device: string, generation: number, subscribe: boolean) {
    const peer = peers.get(device);
    if (!peer) return;
    peer.reading = true;
    try {
      if (subscribe || source.getSubscriptionIdentity?.(device, ['sessions']) == null) {
        await source.subscribe(owner, device, ['sessions']);
      }
    } catch {
      peer.reading = false;
      if (!active()) return;
      note('foreground activity read failed', 'request', peer.attempts);
      retry(device);
      return;
    }
    peer.reading = false;
    await readPeer(device, generation);
  }

  listeners.add(receive);
  void (async () => {
    const roster = await source.readDeviceList();
    if (!active() || roster.stale) return;
    devices = roster.devices.filter(device => !device.isSelf && ['darwin', 'win32', 'linux'].includes(device.platform ?? ''));
    const online = devices.filter(device => device.online && device.remoteControlEnabled)
      .sort((a, b) => a.deviceId < b.deviceId ? -1 : 1);
    for (const { deviceId } of online) {
      const kept = memory?.peers.get(deviceId);
      peers.set(deviceId, {
        report: kept?.report ?? null, subscription: null, observedAt: kept?.observedAt ?? 0, verified: false,
        staleSince: kept?.staleSince, reading: false, attempts: 0, attemptIdentity: null,
      });
    }
    for (const deviceId of memory?.peers.keys() ?? []) if (!peers.has(deviceId)) memory?.peers.delete(deviceId);
    for (const { deviceId } of online) void connect(deviceId, readGeneration, true);
  })().catch(() => { });

  let rechecking = false;
  return {
    async recheck() {
      if (!active() || rechecking || !peers.size) return;
      rechecking = true;
      const generation = ++readGeneration;
      clearCoalesceTimer();
      previous = undefined;
      lastWrittenStatus = undefined;
      for (const [device, peer] of peers) {
        if (isFresh(device, peer)) peer.staleSince = Date.now();
        peer.verified = false;
      }
      try {
        await Promise.all([...peers.keys()].map(device => readPeer(device, generation)));
      } finally {
        rechecking = false;
      }
    },
    rosterChanged(device: { deviceId: string; online: boolean; remoteControlEnabled: boolean; platform: string }) {
      if (!['darwin', 'win32', 'linux'].includes(device.platform)) return false;
      const known = devices.find(row => row.deviceId === device.deviceId);
      return known ? known.online !== device.online || (device.online && known.remoteControlEnabled !== device.remoteControlEnabled)
        : device.online;
    },
    dispose() {
      disposed = true;
      clearCoalesceTimer();
      for (const [device, peer] of peers) {
        if (peer.retry !== undefined) clearTimeout(peer.retry);
        if (!memory) continue;
        if (!peer.report) memory.peers.delete(device);
        else memory.peers.set(device, { report: peer.report, observedAt: peer.observedAt,
          staleSince: isFresh(device, peer) ? Date.now() : peer.staleSince ?? Date.now() });
      }
      if (memory) memory.writtenObservedAt = lastWrittenObservedAt;
      listeners.delete(receive);
      for (const device of peers.keys()) void source.unsubscribe(owner, device, ['sessions']).catch(() => {});
    },
  };
}
