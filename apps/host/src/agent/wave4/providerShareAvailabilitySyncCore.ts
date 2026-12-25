import type { ProviderShareOwned } from '@cindy/device-link';
import { pluginEngineKeyFromProviderId } from '../../../../desktop/src/shared/pluginEngines.js';
import type { resetStandbyPublishBackoff, resetStandbyUsageBackoff } from '../../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';

export const PROVIDER_SHARE_AVAILABILITY_SYNC = {
  policyDebounceMs: 500,
  intervalMs: 60_000,
  maxShareSnapshots: 2048,
  notes: {
    agentNet: 'Agent-Net 分享（有路由，或加密专用策略）不发布旧路由可用性，记为 UNSUPPORTED_CAPABILITY；没有 Agent-Net 路由端口时同样不发布，无法区分就不冒险。',
    guests: '待命访客刷新（refreshStandbyGuests）属于访客侧和 Agent-Net 委托，归第 6 单，这里不做。',
  },
} as const;

export interface ProviderShareAvailabilityRoutes {
  allowsLegacy(): boolean;
  route(resourceId: string): unknown;
}

export interface ProviderShareAvailabilityTimers {
  setInterval(work: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(work: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ProviderShareAvailabilitySyncSources {
  shares(): readonly ProviderShareOwned[];
  deviceId(): string | null;
  agentNet?: ProviderShareAvailabilityRoutes;
  publish?(shares: readonly ProviderShareOwned[]): Promise<void>;
  usage?: { flush(): Promise<void>; import(shareId: string): Promise<void> };
  resetPublishBackoff: typeof resetStandbyPublishBackoff;
  resetUsageBackoff: typeof resetStandbyUsageBackoff;
  warn(message: string, details: Record<string, unknown>): void;
  timers?: ProviderShareAvailabilityTimers;
}

export interface ProviderShareAvailabilitySync {
  start(): void;
  stop(): void;
  running(): boolean;
  queue(reasons: { publish?: boolean; usage?: boolean }): void;
  policyChanged(providerId?: string): void;
  sharesChanged(): void;
  unsupported(): readonly string[];
  idle(): Promise<void>;
}

const NODE_TIMERS: ProviderShareAvailabilityTimers = {
  setInterval: (work, ms) => { const handle = setInterval(work, ms); handle.unref?.(); return handle; },
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
  setTimeout: (work, ms) => { const handle = setTimeout(work, ms); handle.unref?.(); return handle; },
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function summary(share: ProviderShareOwned) {
  return {
    shareId: share.shareId, hostDeviceId: share.hostDeviceId, providerId: share.providerId,
    members: [...share.members]
      .map(member => [member.memberId, member.joinedAt, member.status] as const)
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))
        || String(a[1]).localeCompare(String(b[1]))
        || String(a[2]).localeCompare(String(b[2]))),
  };
}

export function createProviderShareAvailabilitySync(sources: ProviderShareAvailabilitySyncSources): ProviderShareAvailabilitySync {
  const timers = sources.timers ?? NODE_TIMERS;
  let active = false;
  let epoch = 0;
  let pendingPublish = false;
  let pendingUsage = false;
  let loop: Promise<void> | null = null;
  let interval: unknown = null;
  let debounce: unknown = null;
  let snapshot: string | undefined;
  let shareSnapshots = new Map<string, string>();
  let skipped: readonly string[] = [];

  function classify(): { legacy: boolean; standby: ProviderShareOwned[]; unsupported: string[] } {
    const routes = sources.agentNet;
    const shares = sources.shares();
    let legacy = false;
    try { legacy = !!routes && routes.allowsLegacy(); } catch { legacy = false; }
    const self = sources.deviceId();
    const standby: ProviderShareOwned[] = [];
    const unsupported: string[] = [];
    for (const share of shares) {
      if (pluginEngineKeyFromProviderId(share.providerId)) continue;
      if (share.hostDeviceId && self && share.hostDeviceId !== self) continue;
      let agentNet = !legacy;
      if (!agentNet) {
        try { agentNet = !!routes!.route(share.shareId); } catch { agentNet = true; }
      }
      if (agentNet) unsupported.push(share.shareId);
      else standby.push(share);
    }
    return { legacy, standby, unsupported };
  }

  function runLoop(): Promise<void> {
    return (async () => {
      while (active && (pendingPublish || pendingUsage)) {
        const doPublish = pendingPublish;
        const doUsage = pendingUsage;
        pendingPublish = false;
        pendingUsage = false;
        const current = epoch;
        const { legacy, standby, unsupported } = classify();
        skipped = unsupported;
        const tasks: Array<() => Promise<void>> = [];
        const publish = sources.publish;
        if (doPublish && publish && standby.length > 0) tasks.push(() => publish(standby));
        const usage = sources.usage;
        if (doUsage && legacy && usage) {
          tasks.push(() => usage.flush());
          for (const share of standby) tasks.push(() => usage.import(share.shareId));
        }
        for (const work of tasks) {
          if (!active || current !== epoch) break;
          try { await work(); }
          catch (error) { sources.warn('shared standby synchronization unavailable', { error: String(error) }); }
        }
      }
    })().finally(() => { loop = null; });
  }

  function queue(reasons: { publish?: boolean; usage?: boolean }) {
    if (!active) return;
    if (reasons.publish) pendingPublish = true;
    if (reasons.usage) pendingUsage = true;
    if (!pendingPublish && !pendingUsage) return;
    if (loop) return;
    loop = runLoop();
  }

  return {
    start() {
      if (active) return;
      active = true;
      epoch += 1;
      snapshot = undefined;
      shareSnapshots = new Map();
      interval = timers.setInterval(() => queue({ publish: true, usage: true }), PROVIDER_SHARE_AVAILABILITY_SYNC.intervalMs);
    },
    stop() {
      if (!active) return;
      active = false;
      epoch += 1;
      pendingPublish = false;
      pendingUsage = false;
      if (debounce !== null) { timers.clearTimeout(debounce); debounce = null; }
      if (interval !== null) { timers.clearInterval(interval); interval = null; }
      shareSnapshots = new Map();
      snapshot = undefined;
    },
    running: () => active,
    queue,
    policyChanged(providerId) {
      if (providerId) {
        for (const share of sources.shares()) {
          if (share.providerId !== providerId || !share.shareId) continue;
          sources.resetPublishBackoff({ kind: 'bad_request', shareId: share.shareId });
          sources.resetPublishBackoff({ kind: 'conflict', shareId: share.shareId });
        }
      } else {
        sources.resetPublishBackoff({ kind: 'bad_request' });
        sources.resetPublishBackoff({ kind: 'conflict' });
      }
      if (!active) return;
      if (debounce !== null) timers.clearTimeout(debounce);
      debounce = timers.setTimeout(() => {
        debounce = null;
        queue({ publish: true });
      }, PROVIDER_SHARE_AVAILABILITY_SYNC.policyDebounceMs);
    },
    sharesChanged() {
      if (!active) return;
      const current = [...sources.shares()].sort((a, b) => (a.shareId ?? '').localeCompare(b.shareId ?? ''));
      const next = new Map<string, string>();
      const serialized = JSON.stringify(current.map(share => {
        const row = summary(share);
        if (share.shareId) next.set(share.shareId, JSON.stringify(row));
        return row;
      }));
      if (serialized === snapshot) return;
      for (const [shareId, value] of next) {
        if (shareSnapshots.get(shareId) === value) continue;
        shareSnapshots.delete(shareId);
        if (shareSnapshots.size >= PROVIDER_SHARE_AVAILABILITY_SYNC.maxShareSnapshots) {
          shareSnapshots.delete(shareSnapshots.keys().next().value!);
        }
        shareSnapshots.set(shareId, value);
        sources.resetPublishBackoff({ shareId });
        sources.resetUsageBackoff({ shareId });
      }
      snapshot = serialized;
      queue({ publish: true, usage: true });
    },
    unsupported: () => skipped,
    idle: async () => { while (loop) await loop; },
  };
}
