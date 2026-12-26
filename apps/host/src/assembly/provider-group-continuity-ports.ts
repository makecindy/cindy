import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { groupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { captureProviderManagementScope } from '../../../desktop/src/main/provider-group/managementScope.js';
import { hostSessionIdFor } from '../../../desktop/src/main/remote-agent/host/sessionIdentity.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import {
  accessChangeListener, attachProviderGroupContinuityEvents, continuityAccess, continuityFastPolicyRequired, continuityProviderEpoch,
  continuityRemoteAllowed, continuityRunningTurns, continuityRunningTurnsFor, continuityUncachedInvoke, createProviderGroupContinuityBindFast,
  createProviderGroupContinuityInspect, followSource, PROVIDER_GROUP_CONTINUITY_PORTS_NOTES,
  type ProviderGroupContinuityCatalogEntry, type ProviderGroupContinuityFastStore, type ProviderGroupContinuityProviderAccess, type ProviderGroupContinuityRemoteControlAccess,
  type ProviderGroupContinuityRunning, type ProviderGroupContinuityTargets, type ProviderGroupContinuityWorkerLink,
} from '../agent/wave4/providerGroup/continuityPortsCore.js';
import type { ProviderGroupContinuityWait } from '../agent/wave4/providerGroup/continuityGrantCore.js';
import {
  createHostProviderGroupContinuityInbound, HOST_PROVIDER_GROUP_CONTINUITY_INBOUND_NOTES, type HostProviderGroupContinuityInbound,
  type HostProviderGroupContinuityLink,
} from './provider-group-continuity-inbound.js';

export const HOST_PROVIDER_GROUP_CONTINUITY_PORTS_NOTES = {
  once: '属主装配处调用一次 createHostProviderGroupContinuity：返回的 prepareContinuity、continuity、runningTurns 原样并进 provider-group:remote 入站来源，attach 挂上全部订阅并返回释放函数，属主关闭时 close。',
  hold: 'hold 的前置时点是 input-queue 的 beforeProfileHold（由 X3-1 在 input-queue.mjs 补齐，本包不修改 input-queue.mjs）：它在 hold 代次变化、isHeldForDesktop 变真之前同步调用。主接线时由 main.ts 建一份 createHostProviderGroupContinuityHoldHooks 交给 createInputQueue，再把同一份交给这里订阅；没有交进来就没有 hold 前的撤回，只剩每次发送前的 hold 检查。',
  owner: '换属主的前置时点是 onAppSessionInvalidated：beginAppSessionBoundary 和两种 commit 都在改 active（属主键）之前同步调用它，Host 的写权拒绝（原生 Skill 交接排空）也在它之后才开始。',
  dormant: HOST_PROVIDER_GROUP_CONTINUITY_INBOUND_NOTES.dormant,
  ...PROVIDER_GROUP_CONTINUITY_PORTS_NOTES,
} as const;

export interface HostProviderGroupContinuityDeviceLink extends ProviderGroupContinuityWorkerLink {
  getSelfDeviceId(): string | null | undefined;
  getRemoteLinkCloseEpoch(deviceId: string): number;
  onRemoteLinkClosed?(listener: (deviceId: string) => void): () => void;
  readonly remoteControlAccess?: ProviderGroupContinuityRemoteControlAccess;
}

export interface HostProviderGroupContinuityHoldHooks {
  beforeProfileHold(): void;
  onBeforeProfileHold(listener: () => void): () => void;
}

export function createHostProviderGroupContinuityHoldHooks(): HostProviderGroupContinuityHoldHooks {
  const listeners = new Set<() => void>();
  return {
    beforeProfileHold() {
      for (const listener of [...listeners]) {
        try { listener(); } catch { }
      }
    },
    onBeforeProfileHold(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export interface HostProviderGroupContinuitySources {
  deviceLink(): HostProviderGroupContinuityDeviceLink | null;
  remoteProviderAccess(): ProviderGroupContinuityProviderAccess | null;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  storage: {
    readonly groups: {
      readProviderGroup(providerId: string): ProviderGroupConfig | null;
      onProviderGroupChanged(listener: (providerId: string) => void): () => void;
    };
    withWriter<T>(task: () => Promise<T>): Promise<T>;
  };
  listProviders(): Promise<readonly ProviderView[]>;
  readRunningTurns(): Promise<ProviderGroupContinuityRunning> | ProviderGroupContinuityRunning | undefined;
  holdHooks?: Pick<HostProviderGroupContinuityHoldHooks, 'onBeforeProfileHold'>;
  ownerKey?(): string;
  onOwnerChanging?(listener: () => void): () => void;
  catalog?(): { readonly providers: readonly NonNullable<ProviderGroupContinuityCatalogEntry>[] };
  fastPolicy?: ProviderGroupContinuityFastStore;
  captureScope?(): () => void;
  wall?(): number;
  mono?(): number;
  newId?(): string;
  wait?(ms: number): ProviderGroupContinuityWait;
}

export interface HostProviderGroupContinuity extends Pick<HostProviderGroupContinuityInbound, 'prepareContinuity' | 'continuity'> {
  runningTurns(): Promise<ProviderGroupContinuityRunning>;
  runningTurnsFor(id: string): Promise<number | null>;
  attach(): () => void;
  close(): void;
}

export function createHostProviderGroupContinuity(sources: HostProviderGroupContinuitySources): HostProviderGroupContinuity {
  const ownerKey = sources.ownerKey ?? activeOwnerScopeKey;
  const store = sources.fastPolicy ?? groupFastPolicyStore;
  const fastPolicyStore: ProviderGroupContinuityFastStore = {
    received: (origin, group) => store.received(origin, group),
    receive: (...args) => sources.storage.withWriter(() => store.receive(...args)),
    suppress: (sessionId, origin, group) => store.suppress(sessionId, origin, group),
  };
  let inbound: HostProviderGroupContinuityInbound | null = null;
  const targets: ProviderGroupContinuityTargets = {
    invalidateGroup: group => inbound?.invalidateGroup(group),
    invalidateDevice: deviceId => inbound?.invalidateDevice(deviceId),
    invalidateAll: () => inbound?.invalidateAll(),
    retireStale: () => inbound?.retireStale(),
  };
  const later = () => queueMicrotask(() => {
    try { targets.retireStale(); } catch { }
  });
  const onAccess = accessChangeListener(targets);
  const link = followSource(() => sources.deviceLink(), current => {
    const offs = [current.remoteControlAccess?.onChanged(onAccess), current.onRemoteLinkClosed?.(deviceId => targets.invalidateDevice(deviceId))];
    return () => { for (const off of offs) off?.(); };
  }, later);
  const providers = followSource(() => sources.remoteProviderAccess(),
    current => current.onRemoteProviderAccessChanged(providerId => {
      targets.invalidateGroup(providerId);
      later();
    }), later);
  const adapters = new WeakMap<HostProviderGroupContinuityDeviceLink, HostProviderGroupContinuityLink>();
  const adapt = (current: HostProviderGroupContinuityDeviceLink | null) => {
    if (!current) return null;
    let adapted = adapters.get(current);
    if (!adapted) {
      adapted = {
        getSelfDeviceId: () => current.getSelfDeviceId(),
        getRemoteLinkCloseEpoch: deviceId => current.getRemoteLinkCloseEpoch(deviceId),
        invokeUncached: continuityUncachedInvoke(current),
      };
      adapters.set(current, adapted);
    }
    return adapted;
  };
  const providerAccess = () => providers.sync();
  const runningTurns = continuityRunningTurns(() => sources.readRunningTurns());
  const readGroup = (group: string) => sources.storage.groups.readProviderGroup(group);
  const isRemoteAllowed = continuityRemoteAllowed(providerAccess);
  const fastPolicyRequired = continuityFastPolicyRequired(sources.catalog ?? getActiveCatalog);
  const created = createHostProviderGroupContinuityInbound({
    link: () => adapt(link.sync()),
    access: continuityAccess(() => link.sync()?.remoteControlAccess),
    providerAccessEpoch: continuityProviderEpoch(providerAccess),
    ownerKey,
    holdGeneration: () => sources.holdGeneration(),
    isProfileHeld: () => sources.isProfileHeld(),
    readGroup,
    isRemoteAllowed,
    fastPolicyRequired,
    executor: {
      inspect: createProviderGroupContinuityInspect({
        captureScope: sources.captureScope ?? (() => captureProviderManagementScope(ownerKey)),
        listProviders: () => sources.listProviders(),
        isRemoteAllowed,
        runningTurns,
        fastPolicyRequired,
      }),
      bindFast: createProviderGroupContinuityBindFast({
        store: fastPolicyStore,
        selfDeviceId: () => link.sync()?.getSelfDeviceId() ?? null,
        hostSessionIdFor,
      }),
    },
    ...(sources.wall ? { wall: sources.wall } : {}),
    ...(sources.mono ? { mono: sources.mono } : {}),
    ...(sources.newId ? { newId: sources.newId } : {}),
    ...(sources.wait ? { wait: sources.wait } : {}),
  });
  inbound = created;
  let detach: (() => void) | null = null;
  let closed = false;
  const release = () => {
    detach?.();
    detach = null;
  };
  return {
    ...(created.prepareContinuity ? { prepareContinuity: created.prepareContinuity } : {}),
    ...(created.continuity ? { continuity: created.continuity } : {}),
    runningTurns,
    runningTurnsFor: continuityRunningTurnsFor(runningTurns, readGroup),
    attach() {
      if (closed) return () => {};
      if (!detach) {
        const events = attachProviderGroupContinuityEvents(targets, {
          onBeforeProfileHold: listener => sources.holdHooks?.onBeforeProfileHold(listener) ?? (() => {}),
          onOwnerChanging: listener => (sources.onOwnerChanging ?? onAppSessionInvalidated)(listener),
          onGroupChanged: listener => sources.storage.groups.onProviderGroupChanged(group => listener(group)),
        });
        link.start();
        providers.start();
        detach = () => {
          events();
          link.stop();
          providers.stop();
        };
      }
      return release;
    },
    close() {
      if (closed) return;
      closed = true;
      release();
      created.close();
    },
  };
}
