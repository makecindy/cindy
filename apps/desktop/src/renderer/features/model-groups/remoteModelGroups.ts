import type { ModelGroupBindSessionResult, ModelGroupDeferredChoice } from '../../../shared/modelGroups';
/**
 * 另一台电脑的模型组(model-groups.md §6.3)：远程控制那台电脑、或在本机选择器「其他电脑」那一段时，
 * 列出那台电脑自己的模式，选路、提交记录、记绑定与写说明都由那台电脑做。
 *
 * 读取按需：选择器打开时每台电脑读一次，15 秒内再打开复用上次的答案；不轮询。对端明确不支持
 * (`channel 'model-groups:get' not allowed remotely` 或线性缺 handler)由 preload `remoteReadBridge`
 * 按连接代记忆，本模块只维护当前 `(dataOwnerId, generation)` 下的业务快照与 15s 新鲜窗口。
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { isScopedPeer } from '@cindy/device-link';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { subscribeDeviceProviders } from '@/hooks/useDeviceProviders';
import { createLogger } from '@/lib/logger';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractRemoteOptionalReadMiss } from '@/utils/ipcError';

import {
  MODEL_GROUPS_IPC,
  modelGroupResolveResultFromRemote,
  modelGroupSelectionForOwner,
  modelGroupsConfigFromRemote,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupRouteNote,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
  type ModelGroupsConfig,
  type ModelGroupSwitchOffer,
} from '../../../shared/modelGroups';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../../shared/subscriptionAccounts';

const log = createLogger('model-groups:remote');

export const DEVICE_MODEL_GROUPS_REREAD_MS = 15_000;

/** null = 还没读到(或那台电脑现在连不上)；unsupported = 那台电脑不认识模型组。 */
export interface DeviceModelGroupsSnapshot {
  config: ModelGroupsConfig | null;
  unsupported: boolean;
}

const UNREAD: DeviceModelGroupsSnapshot = Object.freeze({ config: null, unsupported: false });

interface DeviceGroups {
  read(): Promise<void>;
  invalidateByRemoteChange(): void;
  watchActive(): () => void;
  subscribe(listener: () => void): () => void;
  snapshot(): DeviceModelGroupsSnapshot;
  isSettled(): boolean;
  evict(): void;
}

let devicesByOwner = new WeakMap<DataOwnerGeneration, Map<string, DeviceGroups>>();

export function isModelGroupsUnsupportedError(error: unknown): boolean {
  return extractRemoteOptionalReadMiss(error, MODEL_GROUPS_IPC.GET) !== null;
}

function readDeviceLink(): NonNullable<Window['electronAPI']>['deviceLink'] | undefined {
  try {
    return typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  } catch {
    return undefined;
  }
}

function invoke<T>(deviceId: string, channel: string, args: unknown[]): Promise<T> {
  const api = readDeviceLink();
  if (!api?.invoke) return Promise.reject(new Error('device link unavailable'));
  return api.invoke(deviceId, channel, args) as Promise<T>;
}

let observedLink: unknown = undefined;
let detachReconnectWatch: (() => void) | null = null;
const knownPeers = new Map<string, { online: boolean; remoteControlEnabled: boolean; appVersion?: string }>();

/**
 * 全局离线或控制权变更时原地清空当前 owner 下各设备的快照，不移除 `Map` 里的 `DeviceGroups` 实例：
 * 已挂载组件的 `useMemo` 与重连后新挂载组件继续共享同一个 `entry`，避免新旧组件各自读写不同缓存。
 */
function evictAllCurrentOwnerDeviceModelGroups(): void {
  const devices = devicesByOwner.get(getDataOwnerGeneration());
  if (!devices) return;
  for (const entry of devices.values()) entry.evict();
}

/**
 * 那台电脑离线、链路重置/重开、版本变化或本机连接状态变化后丢掉旧答案(含「不支持」)：
 * 升级、改了模式或换了版本后，下次打开选择器或目录恢复时重新读。常规同版本在线心跳不触发重读。
 */
function watchReconnects(): void {
  const link = readDeviceLink();
  if (link === observedLink) return;
  const hadPrevious = observedLink !== undefined;
  detachReconnectWatch?.();
  detachReconnectWatch = null;
  observedLink = link;
  knownPeers.clear();
  if (hadPrevious) evictAllCurrentOwnerDeviceModelGroups();
  if (!link) return;

  const offs = [
    link.onPeerLinkReset?.((event) => {
      knownPeers.delete(event.deviceId);
      evictDeviceModelGroups(event.deviceId);
    }),
    link.onPeerLinkReopened?.((event) => {
      evictDeviceModelGroups(event.deviceId);
    }),
    link.onAccessRevoked?.((event) => {
      knownPeers.delete(event.deviceId);
      evictDeviceModelGroups(event.deviceId);
    }),
    link.onControlTargetChanged?.((event) => {
      knownPeers.delete(event.deviceId);
      evictDeviceModelGroups(event.deviceId);
    }),
    link.onPresenceChanged?.((presence) => {
      const prev = knownPeers.get(presence.deviceId);
      const remoteControlEnabled = presence.remoteControlEnabled !== false;
      if (!presence.online || !remoteControlEnabled) {
        knownPeers.delete(presence.deviceId);
        evictDeviceModelGroups(presence.deviceId);
        return;
      }
      const appVersion = typeof presence.appVersion === 'string' ? presence.appVersion : prev?.appVersion;
      if (!knownPeers.has(presence.deviceId) && knownPeers.size >= 256) {
        const oldest = knownPeers.keys().next().value;
        if (oldest !== undefined) knownPeers.delete(oldest);
      }
      knownPeers.set(presence.deviceId, { online: true, remoteControlEnabled: true, appVersion });
      if (
        prev &&
        (!prev.online ||
          !prev.remoteControlEnabled ||
          (prev.appVersion !== undefined && appVersion !== undefined && prev.appVersion !== appVersion))
      ) {
        evictDeviceModelGroups(presence.deviceId);
      }
    }),
    link.onStatusChanged?.((payload) => {
      const changedDeviceId = (payload as { dataPathChangedDeviceId?: unknown } | undefined)?.dataPathChangedDeviceId;
      if (typeof changedDeviceId === 'string' && changedDeviceId) {
        evictDeviceModelGroups(changedDeviceId);
      } else if (payload?.status !== 'online') {
        knownPeers.clear();
        evictAllCurrentOwnerDeviceModelGroups();
      }
    }),
    link.onOwnershipChanged?.(() => {
      knownPeers.clear();
      evictAllCurrentOwnerDeviceModelGroups();
    }),
    link.onRemotePush?.((push, stamp) => {
      const payload = push.payload as { providerId?: unknown; change?: unknown } | null | undefined;
      if (
        push.channel !== SUBSCRIPTION_ACCOUNTS_CHANGED ||
        Boolean(payload?.change) ||
        typeof payload?.providerId !== 'string' ||
        !pluginEngineKeyFromProviderId(payload.providerId) ||
        !isDeviceLinkRemotePushCurrent(push, stamp)
      ) {
        return;
      }
      devicesByOwner.get(getDataOwnerGeneration())?.get(push.deviceId)?.invalidateByRemoteChange();
    }),
  ];

  detachReconnectWatch = () => {
    for (const off of offs) off?.();
  };
}

function deviceGroups(owner: DataOwnerGeneration, deviceId: string): DeviceGroups {
  watchReconnects();
  let devices = devicesByOwner.get(owner);
  if (!devices) {
    devices = new Map();
    devicesByOwner.set(owner, devices);
  }
  const known = devices.get(deviceId);
  if (known) return known;
  let current: DeviceModelGroupsSnapshot = UNREAD;
  let settled = false;
  let pending: Promise<void> | undefined;
  let invalidatedWhileInFlight = false;
  let activeWatchers = 0;
  let generation = 0;
  let readAt = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const markSettled = () => {
    if (settled) return;
    settled = true;
    notify();
  };
  const publish = (next: DeviceModelGroupsSnapshot) => {
    current = next;
    notify();
  };
  const entry: DeviceGroups = {
    read() {
      watchReconnects();
      if (
        !owner.dataOwnerId ||
        !isDataOwnerGenerationCurrent(owner) ||
        isScopedPeer(deviceId) ||
        isProviderShareAgentDeviceId(deviceId)
      ) {
        if (isDataOwnerGenerationCurrent(owner)) markSettled();
        return Promise.resolve();
      }
      if (pending) return pending;
      // 成功快照在 15s 新鲜窗口内直接复用；负能力判断交给 preload `remoteReadBridge`，
      // 以便同 appVersion 下仅 `allowlistHash` / `capabilities` 经 `openLink` 变化且无额外 reset/presence 时，
      // 下一次 `read()` 能立即穿透重探，而仍为旧端时由 bridge 本机短路且下方不重复 publish。
      if (!current.unsupported && readAt > 0 && Date.now() - readAt < DEVICE_MODEL_GROUPS_REREAD_MS) {
        markSettled();
        return Promise.resolve();
      }
      const readGeneration = generation;
      let run: Promise<void> | undefined;
      run = (async () => {
        try {
          while (true) {
            invalidatedWhileInFlight = false;
            try {
              const reply = await invoke<unknown>(deviceId, MODEL_GROUPS_IPC.GET, [{ includeSourceRoutes: true }]);
              if (!isDataOwnerGenerationCurrent(owner) || readGeneration !== generation) return;
              readAt = invalidatedWhileInFlight ? 0 : Date.now();
              const config = modelGroupsConfigFromRemote(reply);
              const changed = current.unsupported || !current.config || JSON.stringify(current.config) !== JSON.stringify(config);
              const settledChanged = !settled;
              settled = true;
              if (changed) {
                publish({ config, unsupported: false });
              } else if (settledChanged) {
                notify();
              }
            } catch (error: unknown) {
              // 连不上、本机策略拦截或普通权限拒绝时保留上一次答案且不占用 15s 新鲜窗口；仅远端明确缺接口记为不支持。
              if (!isDataOwnerGenerationCurrent(owner) || readGeneration !== generation) return;
              if (isModelGroupsUnsupportedError(error)) {
                const changed = !current.unsupported || current.config !== null;
                const settledChanged = !settled;
                settled = true;
                if (changed) {
                  publish({ config: null, unsupported: true });
                } else if (settledChanged) {
                  notify();
                }
                return;
              }
              log.warn('device model groups unavailable', error);
              markSettled();
            }
            const shouldRepeat =
              invalidatedWhileInFlight &&
              activeWatchers > 0 &&
              !current.unsupported &&
              isDataOwnerGenerationCurrent(owner) &&
              readGeneration === generation;
            if (!shouldRepeat) break;
          }
        } finally {
          if (pending === run) pending = undefined;
        }
      })();
      pending = run;
      return run;
    },
    invalidateByRemoteChange() {
      if (current.unsupported || !isDataOwnerGenerationCurrent(owner)) return;
      readAt = 0;
      if (pending) {
        invalidatedWhileInFlight = true;
      } else if (activeWatchers > 0) {
        void entry.read();
      }
    },
    watchActive() {
      activeWatchers += 1;
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        activeWatchers = Math.max(0, activeWatchers - 1);
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot() {
      return isDataOwnerGenerationCurrent(owner) ? current : UNREAD;
    },
    isSettled() {
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (
        !owner.dataOwnerId ||
        !readDeviceLink() ||
        isScopedPeer(deviceId) ||
        isProviderShareAgentDeviceId(deviceId)
      ) {
        return true;
      }
      return settled;
    },
    evict() {
      generation += 1;
      pending = undefined;
      invalidatedWhileInFlight = false;
      readAt = 0;
      const settledChanged = settled;
      settled = false;
      if (current !== UNREAD) publish(UNREAD);
      else if (settledChanged) notify();
    },
  };
  devices.set(deviceId, entry);
  return entry;
}

/** 那台电脑解除配对、关了远程控制或重连时调用：丢掉旧答案，下次打开选择器重新读。 */
export function evictDeviceModelGroups(deviceId: string): void {
  devicesByOwner.get(getDataOwnerGeneration())?.get(deviceId)?.evict();
}

/** 测试用：清掉全部缓存。 */
export function resetDeviceModelGroupsForTests(): void {
  evictAllCurrentOwnerDeviceModelGroups();
  devicesByOwner = new WeakMap();
  detachReconnectWatch?.();
  detachReconnectWatch = null;
  observedLink = undefined;
  knownPeers.clear();
}

function subscribeNone(): () => void {
  return () => undefined;
}

function unread(): DeviceModelGroupsSnapshot {
  return UNREAD;
}

function settledTrue(): boolean {
  return true;
}

/** 一台电脑的模式(远程控制那台时用)；readOnEntry 时挂载即读一次，并在重连目录就绪时自动补读。 */
export function useDeviceModelGroups(
  deviceId: string | null | undefined,
  readOnEntry = false,
): DeviceModelGroupsSnapshot & { settled: boolean; read: () => void } {
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const entry = useMemo(() => (deviceId ? deviceGroups(owner, deviceId) : null), [owner, deviceId]);
  const read = useCallback(() => { void entry?.read(); }, [entry]);
  useEffect(() => {
    if (!readOnEntry || !entry || !owner.dataOwnerId || !deviceId || !readDeviceLink() || isScopedPeer(deviceId) || isProviderShareAgentDeviceId(deviceId)) return;
    const stopActive = entry.watchActive();
    read();
    const offProviders = subscribeDeviceProviders(deviceId, (event) => {
      if (event.status === 'ready') read();
    });
    return () => {
      stopActive();
      offProviders();
    };
  }, [readOnEntry, entry, owner.dataOwnerId, deviceId, read]);
  const snapshot = useSyncExternalStore(entry?.subscribe ?? subscribeNone, entry?.snapshot ?? unread, unread);
  const settled = useSyncExternalStore(entry?.subscribe ?? subscribeNone, entry?.isSettled ?? settledTrue, settledTrue);
  return { ...snapshot, settled, read };
}

/** 几台电脑的模式(本机选择器「其他电脑」那几段)；选择器打开时调用 read() 并在打开期间保持活跃订阅，关闭时释放。 */
export function useDevicesModelGroups(deviceIds: readonly string[]): {
  groups: ReadonlyMap<string, DeviceModelGroupsSnapshot>;
  settled: ReadonlyMap<string, boolean>;
  read: () => () => void;
  readDeviceOnce: (deviceId: string) => void;
} {
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const key = [...new Set(deviceIds)].sort().join('\n');
  const entries = useMemo(
    () => (key ? key.split('\n') : []).map((deviceId) => ({ deviceId, entry: deviceGroups(owner, deviceId) })),
    [owner, key],
  );
  const read = useCallback(() => {
    const offs = entries.map(({ entry }) => entry.watchActive());
    for (const { entry } of entries) void entry.read();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const off of offs) off();
    };
  }, [entries]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const readDeviceOnce = useCallback((targetDeviceId: string) => {
    const target = entriesRef.current.find((item) => item.deviceId === targetDeviceId);
    if (target) void target.entry.read();
  }, [owner]);
  const subscribe = useCallback((listener: () => void) => {
    const offs = entries.map(({ entry }) => entry.subscribe(listener));
    return () => { for (const off of offs) off(); };
  }, [entries]);
  const cache = useRef<{ signature: string; value: ReadonlyMap<string, DeviceModelGroupsSnapshot> } | null>(null);
  const getSnapshot = useCallback(() => {
    const snapshots = entries.map(({ deviceId, entry }) => [deviceId, entry.snapshot()] as const);
    const signature = snapshots.map(([deviceId, snap]) => `${deviceId}:${snap.unsupported ? 'u' : ''}:${snap.config ? JSON.stringify(snap.config) : ''}`).join('\n');
    if (cache.current?.signature !== signature) cache.current = { signature, value: new Map(snapshots) };
    return cache.current.value;
  }, [entries]);
  const settledCache = useRef<{ signature: string; value: ReadonlyMap<string, boolean> } | null>(null);
  const getSettledSnapshot = useCallback(() => {
    const snapshots = entries.map(({ deviceId, entry }) => [deviceId, entry.isSettled()] as const);
    const signature = snapshots.map(([deviceId, isReady]) => `${deviceId}:${isReady ? '1' : '0'}`).join('\n');
    if (settledCache.current?.signature !== signature) settledCache.current = { signature, value: new Map(snapshots) };
    return settledCache.current.value;
  }, [entries]);
  const groups = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const settled = useSyncExternalStore(subscribe, getSettledSnapshot, getSettledSnapshot);
  return { groups, settled, read, readDeviceOnce };
}

/** 请那台电脑按自己的模式选；失败(连不上、旧版本)返回 null，调用方沿用原来的模型。 */
export async function resolveDeviceModelGroup(
  deviceId: string,
  selection: ModelGroupSelection,
  context?: ModelGroupResolveRequest['context'],
  location?: ModelGroupResolveRequest['location'],
  /** throwOnError: the caller tells the user why routing failed instead of treating it as "no source". */
  options?: { remoteInvocableOnly?: boolean; sshHostId?: string; existingSession?: true; dryRun?: boolean; throwOnError?: true },
): Promise<ModelGroupResolveResult | null> {
  try {
    const request: ModelGroupResolveRequest = {
      selection: modelGroupSelectionForOwner(selection),
      ...(context ? { context } : {}),
      ...(options?.existingSession ? { existingSession: true as const } : {}),
      ...(options?.dryRun ? { dryRun: true } : {}),
      ...(location ? { location } : {}),
      ...(options?.remoteInvocableOnly ? { remoteInvocableOnly: true } : {}),
      ...(options?.sshHostId ? { sshHostId: options.sshHostId } : {}),
    };
    const result = await invoke<ModelGroupResolveResult>(deviceId, MODEL_GROUPS_IPC.RESOLVE, [request]);
    return result && typeof result === 'object' ? modelGroupResolveResultFromRemote(result) : result;
  } catch (err) {
    log.warn('device model group resolve failed', err);
    if (options?.throwOnError) throw err;
    return null;
  }
}

export function commitDeviceModelGroupDecision(deviceId: string, result: ModelGroupResolveResult | null): void {
  if (result?.decisionId) void invoke(deviceId, MODEL_GROUPS_IPC.COMMIT, [result.decisionId])
    .catch((err: unknown) => log.warn('device model group commit failed', err));
}

/** 任务在那台电脑上：记下它用着哪个来源(那台撞配额时据此提议)，并提交这次选路。 */
export async function bindDeviceModelGroupSession(
  deviceId: string,
  sessionId: string,
  selection: ModelGroupSelection,
  result: ModelGroupResolveResult | Pick<ModelGroupSwitchOffer, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'> | null,
  options: { taskEffort?: boolean; taskEffortLevel?: string } = {},
): Promise<void> {
  const route = !result ? null : 'outcome' in result ? (result.outcome === 'routed' ? result.route : null) : result;
  if (!route) return;
  const binding = await invoke<ModelGroupBindSessionResult>(deviceId, MODEL_GROUPS_IPC.BIND_SESSION, [{
    sessionId,
    selection: modelGroupSelectionForOwner(selection),
    route: {
      agentKind: route.agentKind, providerId: route.providerId, model: route.model,
      ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
      ...(route.accountId ? { accountId: route.accountId } : {}),
    },
    ...(options.taskEffort !== undefined ? { taskEffort: options.taskEffort } : {}),
    ...(options.taskEffort === true && options.taskEffortLevel ? { taskEffortLevel: options.taskEffortLevel } : {}),
  }]).catch((err: unknown) => log.warn('device model group binding failed', err));
  if (!binding?.deferred && result && 'outcome' in result) commitDeviceModelGroupDecision(deviceId, result);
}

/** Whether a route was staged for the task's next send; `error` is the refusal, when there was one. */
export type ModelGroupStageOutcome = { staged: true } | { staged: false; error?: unknown };

export async function stageDeviceSessionModelGroup(
  deviceId: string, sessionId: string,
  selection: ModelGroupSelection,
  deferSelection: ModelGroupDeferredChoice,
): Promise<ModelGroupStageOutcome> {
  try {
    const response = await invoke<ModelGroupBindSessionResult>(deviceId, MODEL_GROUPS_IPC.BIND_SESSION, [{ sessionId, selection: modelGroupSelectionForOwner(selection), deferSelection }]);
    return response?.deferred === true ? { staged: true } : { staged: false };
  } catch (error) {
    log.warn('device model group session stage failed', { deviceId, sessionId, error });
    return { staged: false, error };
  }
}

export async function unbindDeviceModelGroupSession(deviceId: string, sessionId: string): Promise<boolean> {
  try {
    const reply = await invoke<{ ok?: boolean; unbound?: boolean }>(deviceId, MODEL_GROUPS_IPC.UNBIND_SESSION, [{ sessionId }]);
    return reply?.unbound === true;
  } catch (err) {
    log.warn('device model group unbind failed', err);
    return false;
  }
}

export async function getDeviceModelGroupSessionBinding(
  deviceId: string,
  sessionId: string,
): Promise<ModelGroupSessionBindingView | null> {
  try {
    const reply = await invoke<ModelGroupSessionBindingView | null>(deviceId, MODEL_GROUPS_IPC.GET_SESSION_BINDING, [{ sessionId }]);
    return reply && typeof reply === 'object' ? reply : null;
  } catch (err) {
    log.warn('device model group session binding read failed', err);
    return null;
  }
}

export async function getDeviceModelGroupSwitchOffer(
  deviceId: string,
  sessionId: string,
  hint?: { providerGroupExhausted?: boolean },
): Promise<ModelGroupSwitchOffer | null> {
  try {
    // providerGroupExhausted 是追加字段：旧主机忽略，照旧给出提议。
    const reply = await invoke<ModelGroupSwitchOffer | null>(deviceId, MODEL_GROUPS_IPC.SWITCH_OFFER, [{
      sessionId, ...(hint?.providerGroupExhausted ? { providerGroupExhausted: true } : {}),
    }]);
    return reply && typeof reply === 'object' ? reply : null;
  } catch (err) {
    log.warn('device model group switch offer unavailable', err);
    return null;
  }
}

/** 请那台电脑在任务里写那一行说明；文字由这一端按自己的语言写好。 */
export function writeDeviceModelGroupRouteNote(deviceId: string, sessionId: string, note: ModelGroupRouteNote | null): void {
  if (!note) return;
  void invoke(deviceId, MODEL_GROUPS_IPC.ROUTE_NOTE, [{ sessionId, note }])
    .catch((err: unknown) => log.warn('device model group route note failed', err));
}
