/**
 * agentCapabilitiesCache —— 远程 agent 能力表的 (deviceId, agentKind) 内存缓存。
 * ---------------------------------------------------------------------------
 * capabilities 是模型 / 权限 / effort 选择器的唯一数据源,旧行为每次进会话页 /
 * 新建页都重新走一次 device-link 往返,期间面板显示「正在读取远程运行能力」+
 * 空模型列表,返回后选项弹入(可见跳变)。能力表按 (设备, agent) 基本不变,
 * 这里对照 deviceProvidersCache 的先例做内存缓存:命中先画,后台静默刷新覆盖
 * (规则 7:先有内容再刷新)。纯逻辑零 react-native,node 可单测。
 */
import { isProviderAccessDeniedError, MetadataSnapshotExpiry } from '@cindy/device-link';
import { getColdStartValue, metadataDiskDeadline, putColdStartValue, subscribeColdStart } from './mobileColdStartCache';
import type { MobileAgentCapabilities } from '@/session/agentCapabilities';

type CapabilityListener = (value: MobileAgentCapabilities | null) => void;

const cache = new Map<string, MobileAgentCapabilities>();
const expiry = new MetadataSnapshotExpiry({ boundUnstampedRetention: true });
// Page and push readers can join the same IPC. Associate its start time with
// the original response so a later joiner cannot extend the snapshot's deadline.
const requestTimes = new WeakMap<object, { wall: number; mono: number }>();
const deviceGen = new Map<string, number>();
const listeners = new Map<string, Set<CapabilityListener>>();
const inflight = new Map<string, { generation: number; promise: Promise<unknown> }>();

/** Share page and push-triggered reads. A newer generation waits for the old
 * physical read to settle, but never adopts its result or revives an old owner. */
export function fetchAgentCapabilities(
  deviceId: string,
  agentKind: string,
  fetcher: () => Promise<unknown>,
): Promise<unknown> {
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const generation = getAgentCapabilitiesGeneration(deviceId);
  deviceGen.set(deviceId, generation);
  const pending = inflight.get(key);
  if (pending) {
    if (pending.generation === generation) return pending.promise;
    return pending.promise.catch(() => undefined).then(() => {
      if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)) throw new Error('Capabilities read superseded');
      return fetchAgentCapabilities(deviceId, agentKind, fetcher);
    });
  }
  expiry.retain(key);
  const requestedAt = { wall: Date.now(), mono: performance.now() };
  const promise = Promise.resolve().then(fetcher).then((raw) => {
    if (raw && typeof raw === 'object') requestTimes.set(raw, requestedAt);
    return raw;
  }, (error: unknown) => {
    if (isAgentCapabilitiesGenerationCurrent(deviceId, generation) && isProviderAccessDeniedError(error)) {
      putColdStartValue('capabilities', key, null);
      retireSnapshot(key);
    }
    throw error;
  });
  inflight.set(key, { generation, promise });
  void promise.finally(() => {
    if (inflight.get(key)?.promise === promise) inflight.delete(key);
  }).catch(() => undefined);
  return promise;
}

export function buildAgentCapabilitiesCacheKey(deviceId: string, agentKind: string): string {
  return `${deviceId} ${agentKind}`;
}

export function getCachedAgentCapabilities(key: string): MobileAgentCapabilities | null {
  return expiry.valid(key) ? cache.get(key) ?? getColdStartValue('capabilities', key) : null;
}

/** 捕获设备当前能力代际；请求完成时必须带回同一代际才能提交。 */
export function getAgentCapabilitiesGeneration(deviceId: string): number {
  return deviceGen.get(deviceId) ?? 0;
}

export function isAgentCapabilitiesGenerationCurrent(
  deviceId: string,
  generation: number,
): boolean {
  return getAgentCapabilitiesGeneration(deviceId) === generation;
}

/** 订阅某设备某 agent 的当前代能力快照。 */
export function subscribeAgentCapabilities(
  deviceId: string,
  agentKind: string,
  listener: CapabilityListener,
): () => void {
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const bucket = listeners.get(key) ?? new Set<CapabilityListener>();
  const stopDisk = subscribeColdStart(() => { if (!cache.has(key)) listener(getColdStartValue('capabilities', key)); });
  bucket.add(listener);
  listeners.set(key, bucket);
  return () => {
    stopDisk();
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(key);
  };
}

export function hasAgentCapabilitiesConsumers(deviceId: string, agentKind: string): boolean {
  return listeners.has(buildAgentCapabilitiesCacheKey(deviceId, agentKind));
}

/** 只提交当前设备代际的结果；成功后通知已挂载页面一次性换入完整快照。 */
export function commitAgentCapabilities(
  deviceId: string,
  agentKind: string,
  generation: number,
  value: MobileAgentCapabilities,
  raw?: unknown,
): boolean {
  if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)) return false;
  const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
  const requestedAt = (raw && typeof raw === 'object' ? requestTimes.get(raw) : undefined)
    ?? { wall: Date.now(), mono: performance.now() };
  if (!expiry.remember(key, raw, requestedAt, () => retireSnapshot(key))) {
    putColdStartValue('capabilities', key, null);
    retireSnapshot(key);
    return false;
  }
  putColdStartValue('capabilities', key, value, metadataDiskDeadline(raw, requestedAt));
  cache.set(key, value);
  for (const listener of listeners.get(key) ?? []) listener(value);
  return true;
}

function retireSnapshot(key: string): void {
  expiry.forget(key);
  if (!cache.delete(key)) return;
  // A synchronous getter can discover expiry during render. Defer UI updates
  // and leave any replacement snapshot committed in the meantime in place.
  queueMicrotask(() => {
    if (cache.has(key)) return;
    for (const listener of listeners.get(key) ?? []) listener(null);
  });
}

/** Transient offline/refresh stale mark: fence pre-disconnect in-flight writes while
 * keeping cached capabilities visible until the next background read commits. */
export function markAgentCapabilitiesStaleForDevice(deviceId: string): void {
  deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
  const prefix = `${deviceId} `;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) expiry.retain(key);
  }
}

/** device-link:设备下线 / 切换时按 deviceId 前缀驱逐(与 providers 缓存同时机由调用方触发)。 */
export function evictAgentCapabilitiesForDevice(deviceId: string): void {
  for (const agent of ['claude-code', 'codex', 'pi']) putColdStartValue('capabilities', buildAgentCapabilitiesCacheKey(deviceId, agent), null);
  const prefix = `${deviceId} `;
  deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) retireSnapshot(key);
  }
}

/** 清空缓存(登出账号隔离用;测试亦复用)。 */
export function resetAgentCapabilitiesCache(): void {
  const deviceIds = new Set(deviceGen.keys());
  for (const key of [...cache.keys(), ...listeners.keys()]) {
    const separator = key.lastIndexOf(' ');
    if (separator > 0) deviceIds.add(key.slice(0, separator));
  }
  for (const deviceId of deviceIds) {
    deviceGen.set(deviceId, getAgentCapabilitiesGeneration(deviceId) + 1);
  }
  for (const key of cache.keys()) retireSnapshot(key);
}
