import type { HostShareUsageLedger } from './provider-share-usage.js';
import path from 'node:path';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { ScopedShareRuntime } from '../agent/wave4/providerShareAccessCore.js';
import { createShareLifecycleCore, type ShareLifecycleSources } from '../agent/wave4/providerShareLifecycleCore.js';
import { createHostShareSnapshot, type HostShareSnapshotSources } from './provider-share-snapshot.js';

const log = createLogger('provider-share:lifecycle');

export const HOST_SHARE_LIFECYCLE_NOTES = {
  scopedRuntime: '每个属主代次只建一份快照（已收分享、分享目录、属主列表），live() 把它作为 ScopedShareRuntime 交给 createHostShareAccess，代次一换就返回 null 并通知 onRuntimeChanged；runtimeKey() 每个代次唯一，统一写权用它当分享作用域。',
  received: '已收分享默认不轮询；第 7 单合装传 startReceived: true 时随代次启动、随代次停止，同一份结果供访问器、分组运行时和来宾本地端口读取。',
  listSource: 'listSource(shareId) 读在用代次属主列表里这一行来自哪个列表源（4c-2 列表合并的 authoritySource 按路由分出 legacy 或 agent-net），没有在用代次、行不在列表里或来源认不出时返回 unknown；G1 闸门的 listSource 接这里。',
} as const;

export interface HostShareLifecycleSources extends ShareLifecycleSources {
  lists: HostShareSnapshotSources['lists'];
  owned: Omit<HostShareSnapshotSources['owned'], 'memberReady' | 'lifecycle'>;
  directory: HostShareSnapshotSources['directory'];
  startReceived?: boolean;
  guestEventsFor?(current: () => boolean): NonNullable<HostShareSnapshotSources['lists']['guestEvents']>;
}

export function createHostShareLifecycle(input: HostShareLifecycleSources,
  services?: { instance: number; authority: { receiptScoped: boolean }; usage: HostShareUsageLedger },
) {
  if (services !== undefined && (!services?.authority?.receiptScoped || !services.usage)) {
    throw new Error('Share authority and usage must be supplied together');
  }
  const membership = services?.usage.membership(input.effects);
  const { lists, owned, directory } = input;
  const file = path.join(input.userDataDir, 'remote-agent', 'provider-share-usage.json');
  const listeners = new Set<() => void>();
  type RouteSource = 'legacy' | 'agent-net' | 'unknown';
  let latest: {
    raw: ReturnType<typeof createHostShareSnapshot>['owned']; runtime: ScopedShareRuntime; key: string; listSource(shareId: string): RouteSource; lastReadFinished(): number;
  } | null = null;
  let generation = 0;
  const emit = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { log.warn('share runtime listener failed'); }
    }
  };
  const core = createShareLifecycleCore({
    ...input,
    scope() {
      if (!input.connected() || !lists.isAuthenticated() || lists.isBoundaryPending() || lists.isProfileHeld()) return null;
      const deviceId = owned.selfDeviceId();
      if (!deviceId) return null;
      const ownerScope = lists.shareOwnerKey();
      const key = JSON.stringify([ownerScope, deviceId, lists.ownerLifetime(), lists.ownerScopeKey(), lists.authorityOwnerKey(),
        lists.endpoint(), lists.authRealm(), lists.encryptedSharing(), lists.sharingPolicyGeneration(), owned.profileHoldGeneration()]);
      return { key, ownerScope, deviceId };
    },
    effects: membership?.effects ?? input.effects,
    openUsage: membership?.openUsage ?? (transactionCheck => createProviderShareUsageStore(file, { transactionCheck })),
    openSnapshot(lifecycle) {
      const snapshot = createHostShareSnapshot({
        lists: { ...lists, isAuthenticated: lifecycle.current,
          ...(input.guestEventsFor ? { guestEvents: input.guestEventsFor(lifecycle.current) } : {}) }, directory,
        owned: { ...owned, lifecycle, memberReady: lifecycle.events.memberReady },
      });
      const key = `share-runtime:${++generation}`;
      const entry = {
        raw: snapshot.owned,
        key: services ? JSON.stringify([services.instance, key]) : key,
        runtime: {
          current: lifecycle.current,
          receivedShares: snapshot.receivedShares,
          shareDirectory: snapshot.shareDirectory,
          owned: snapshot.owned,
        } satisfies ScopedShareRuntime,
        listSource: snapshot.ownedListSource,
        lastReadFinished: () => snapshot.owned.lastReadFinished(),
      };
      latest = entry;
      let stopped = false;
      queueMicrotask(() => {
        if (stopped || latest !== entry) return;
        try {
          if (input.startReceived) snapshot.receivedShares.start({ userDataDir: input.userDataDir });
        } catch (error) {
          log.warn('received shares failed to start', { error: String(error) });
        }
        emit();
      });
      return {
        ...snapshot.owned, captureMemberCommit: snapshot.captureMemberCommit,
        stop() {
          stopped = true;
          snapshot.stop();
          if (latest !== entry) return;
          latest = null;
          emit();
        },
      };
    },
  });
  const live = () => (latest?.runtime.current() ? latest : null);
  return {
    ...core,
    rawOwned() {
      const entry = live();
      if (!entry) return null;
      const rows = entry.raw.complete();
      if (!rows) return null;
      const sequence = entry.lastReadFinished();
      const revision = entry.raw.revision();
      return Object.freeze({
        sequence, revision, key: entry.key,
        complete: () => live() === entry && entry.raw.revision() === revision && entry.lastReadFinished() === sequence
          && entry.raw.complete() === rows ? structuredClone(rows) : null,
      });
    },
    reachableOwned() {
      const entry = live(), listed = entry?.raw.reachable();
      if (!entry || !listed) return null;
      const revision = entry.raw.revision();
      return Object.freeze({
        ...listed,
        shares: () => live() === entry && entry.raw.revision() === revision && entry.raw.reachable()?.sequence === listed.sequence
          ? structuredClone(listed.shares) : null,
      });
    },
    live: () => live()?.runtime ?? null,
    runtimeKey: () => live()?.key ?? null,
    lastReadFinished: () => live()?.lastReadFinished() ?? 0,
    listSource(shareId: string): RouteSource {
      const entry = live();
      if (!entry) return 'unknown';
      try { return entry.listSource(shareId); } catch { return 'unknown'; }
    },
    onRuntimeChanged(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type HostShareLifecycle = ReturnType<typeof createHostShareLifecycle>;
