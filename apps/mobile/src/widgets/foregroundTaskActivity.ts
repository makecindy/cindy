import {
  HOST_TASK_ACTIVITY_COMPANION_JPEG_MAX,
  TASK_ACTIVITY_SNAPSHOT,
  type DeviceView,
  type ForegroundHostTaskActivity,
  type HostTaskActivityCompanion,
} from '@cindy/device-link';
import type { AgentActivityState } from './agentActivity';

type Status = AgentActivityState['status'];
const rank: Record<Status, number> = { attention: 0, completed: 1, error: 1, running: 2 };
const listeners = new Set<(device: string, value: unknown) => void>();

/** No process-wide snapshot cache: a suspended or signed-out consumer owns no reports. */
export function receiveHostTaskActivity(device: string, value: unknown) {
  for (const listener of listeners) listener(device, value);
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
  return report;
}

/** An optional, display-only field: a malformed companion falls back to the mascot
 * instead of discarding an otherwise valid host summary. */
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
/** Coalesce rapid same-status bursts across multiple hosts so ActivityKit/WidgetKit
 * is not woken every second while tasks churn in parallel; status transitions and
 * endings still publish immediately. */
export const FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS = 2_500;

/** One foreground/connection lifetime. Each host supplies the exact projection it uploads
 * for APNs. A list page, a failed read or a missing subscription is never a zero. */
export function startForegroundTaskActivity(source: ForegroundActivitySource, options: {
  active(): boolean;
  labels: Record<Status, string>;
  staleDetail: string;
  url(device: string, session: string): string;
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
  }>();
  const active = () => !disposed && options.active();
  let previous: string | undefined;
  let lastWrittenStatus: Status | null | undefined;
  let lastWriteAt = -Infinity;
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;

  const clearCoalesceTimer = () => {
    if (coalesceTimer !== undefined) {
      clearTimeout(coalesceTimer);
      coalesceTimer = undefined;
    }
  };

  function publish() {
    if (!active() || !peers.size) return;
    let observedAt = 0;
    let count = 0;
    let runningCount = 0;
    let attentionCount = 0;
    let selected: (NonNullable<ForegroundHostTaskActivity['selected']> & { device: string }) | undefined;
    for (const [device, peer] of peers) {
      if (source.getPresenceAvailability(device) === false || !peer.verified || !peer.report || peer.subscription == null
        || peer.subscription !== source.getSubscriptionIdentity?.(device, ['sessions'])) return;
      const { waitingCount, unreadCount, runningCount: running, selected: top } = peer.report;
      observedAt = Math.max(observedAt, peer.observedAt);
      count += waitingCount + unreadCount + running;
      runningCount += running;
      attentionCount += waitingCount;
      if (top && (!selected || rank[top.status] < rank[selected.status])) selected = { ...top, device };
    }
    // An offline computer could still own the last task. Let the server decide when to end.
    if (!selected && devices.some(device => !peers.has(device.deviceId))) return;
    const companion = selected ? parseCompanion(selected.companion, selected.status) : undefined;
    const state: AgentActivityState | null = selected ? {
      status: selected.status, title: selected.title, detail: options.labels[selected.status],
      count, runningCount, attentionCount, staleDetail: options.staleDetail,
      url: options.url(selected.device, selected.sessionId),
      ...(companion ? { companion } : {}),
    } : null;
    const key = JSON.stringify(state);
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
    peer.verified = !!report;
    peer.subscription = identity;
    peer.report = report;
    peer.observedAt = observedAt;
    publish();
  }
  let readGeneration = 0;
  async function readPeer(device: string, generation: number) {
    const subscription = source.getSubscriptionIdentity?.(device, ['sessions']);
    if (!active() || subscription == null) return;
    const current = () => active() && generation === readGeneration
      && subscription === source.getSubscriptionIdentity?.(device, ['sessions']);
    const started = Date.now();
    try {
      const report = await source.invoke(device, TASK_ACTIVITY_SNAPSHOT, [], {
        noResultCache: true,
        preSend() {
          if (!current()) throw new Error('Foreground activity read superseded');
        },
      });
      if (current()) receive(device, report, started);
    } catch { /* An unsupported or unreachable peer leaves APNs in charge. */ }
  }

  listeners.add(receive);
  void (async () => {
    const roster = await source.readDeviceList();
    if (!active() || roster.stale) return;
    devices = roster.devices.filter(device => !device.isSelf && ['darwin', 'win32', 'linux'].includes(device.platform ?? ''));
    const online = devices.filter(device => device.online).sort((a, b) => a.deviceId < b.deviceId ? -1 : 1);
    if (online.some(device => !device.remoteControlEnabled)) return;
    for (const { deviceId } of online) peers.set(deviceId, { report: null, subscription: null, observedAt: 0, verified: false });
    for (const { deviceId } of online) {
      void (async () => {
        await source.subscribe(owner, deviceId, ['sessions']);
        await readPeer(deviceId, readGeneration);
      })().catch(() => { /* An unsupported or unavailable computer leaves APNs in charge. */ });
    }
  })().catch(() => { /* Unknown roster: preserve the account's existing activity. */ });

  let rechecking = false;
  return {
    async recheck() {
      if (!active() || rechecking || !peers.size) return;
      // APNs can legitimately advance first. Re-read the existing links before writing;
      // a conflict neither changes the account roster nor requires new subscriptions.
      rechecking = true;
      const generation = ++readGeneration;
      clearCoalesceTimer();
      previous = undefined;
      lastWrittenStatus = undefined;
      for (const peer of peers.values()) peer.verified = false;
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
      listeners.delete(receive);
      for (const device of peers.keys()) void source.unsubscribe(owner, device, ['sessions']).catch(() => {});
    },
  };
}
