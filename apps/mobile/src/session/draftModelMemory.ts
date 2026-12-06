/**
 * draftModelMemory —— 新建会话草稿的「(被控设备, agent, 来源, 模型) → effort/fast」记忆,
 * AsyncStorage 持久化,跨冷启动生效(**除 AsyncStorage 外零 react-native**,node 可测)。
 *
 * 对位桌面 providerModelMemory(草稿场景那份 localStorage 记忆):模型选择列表里编辑
 * **非选中行**的 effort/fast 时写这里;选行时经共享 resolveEffort / resolveProviderSwitchEffort
 * 恢复(见 providerModelSections.resolveRowSelection)。选中行的 live 值不走这里(活在
 * draft state 里)。与桌面的两点有意差异:
 *   - 顶层多一维 deviceId:手机可控多台桌面,各设备的供应商集合(尤其自定义供应商 id)
 *     可能撞名,不分桶会跨设备串记忆;
 *   - 不做 lastModel:手机没有独立「切来源」入口(行点击总是带 modelId),用不上落点 hint。
 *
 * 读是同步内存缓存(hydrate 后可用),写是同步改缓存 + fire-and-forget 落盘(对齐
 * newSessionPreferenceStore 的容错:落盘失败静默,不影响内存态)。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { AgentKind } from '@cindy/model-providers/types';

const STORAGE_KEY = 'xdtm:draftModelMemory:v1';

/**
 * 与桌面 ModelMemoryAccessors 同形(effort 用 string,消费边界自行窄化):模型选择列表
 * 对非选中行 effort/fast 的读写口。草稿注入 draftModelMemoryFor(deviceId),会话注入
 * sessionModelMirror 的 accessors,组件本身不耦合具体存储。
 */
export interface MobileModelMemoryAccessors {
  clearEffort?(agent: AgentKind, providerId: string, modelId: string): void;
  clearFast?(agent: AgentKind, providerId: string, modelId: string): void;
  getEffort(agent: AgentKind, providerId: string, modelId: string): string | undefined;
  setEffort(agent: AgentKind, providerId: string, modelId: string, effort: string): void;
  getFast(agent: AgentKind, providerId: string, modelId: string): boolean | 'ultrafast' | undefined;
  setFast(agent: AgentKind, providerId: string, modelId: string, enabled: boolean | 'ultrafast'): void;
}

/** 单槽:某 (device, agent, 来源) 下每个模型的 effort/fast。 */
interface Slot {
  effortByModel: Record<string, string>;
  fastByModel: Record<string, boolean | 'ultrafast'>;
}

// deviceId → (`${agent}:${providerId}` → Slot)
type MemoryMap = Record<string, Record<string, Slot>>;

interface Bucket {
  data: MemoryMap;
  /** 尚未灌入磁盘快照时删过的键。hydrate 用它盖掉磁盘上的旧值。 */
  tombstones: Set<string>;
  hydrated: boolean;
}

const buckets = new Map<string, Bucket>();
const accessorsByDevice = new Map<string, MobileModelMemoryAccessors>();

let writeChain: Promise<void> = Promise.resolve();
let epoch = 0;

const listeners = new Set<() => void>();
let version = 0;
function emit(): void {
  version++;
  for (const l of listeners) l();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function getVersion(): number {
  return version;
}
/** React hook —— 订阅记忆变更版本号(写入 / hydrate 完成 / 切号清理时 bump,列表行显示重算)。 */
export function useDraftModelMemoryVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

function storageKey(account: string): string {
  return account ? `${STORAGE_KEY}:${encodeURIComponent(account)}` : STORAGE_KEY;
}

function accountNow(): string {
  return getMobileAuthOwner().accountKey;
}

function bucketFor(account: string): Bucket {
  let bucket = buckets.get(account);
  if (!bucket) {
    bucket = { data: {}, tombstones: new Set(), hydrated: false };
    buckets.set(account, bucket);
  }
  return bucket;
}

function slotKey(agent: AgentKind, providerId: string): string {
  return `${agent}:${providerId}`;
}

function tombstoneId(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  field: 'effort' | 'fast',
  modelId: string,
): string {
  return `${deviceId}\0${slotKey(agent, providerId)}\0${field}\0${modelId}`;
}

function isEmptySlot(slot: Slot): boolean {
  return Object.keys(slot.effortByModel).length === 0 && Object.keys(slot.fastByModel).length === 0;
}

function prune(map: MemoryMap): MemoryMap {
  const out: MemoryMap = {};
  for (const [deviceId, slots] of Object.entries(map)) {
    if (!deviceId) continue;
    const nextSlots: Record<string, Slot> = {};
    for (const [key, slot] of Object.entries(slots)) {
      if (key && !isEmptySlot(slot)) nextSlots[key] = slot;
    }
    if (Object.keys(nextSlots).length > 0) out[deviceId] = nextSlots;
  }
  return out;
}

/** 严格校验落盘数据:只保留 effort 非空 string / fast boolean|'ultrafast' 的条目(对齐桌面 sanitize)。 */
function sanitize(raw: unknown): MemoryMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: MemoryMap = {};
  for (const [deviceId, slots] of Object.entries(raw as Record<string, unknown>)) {
    if (!deviceId || !slots || typeof slots !== 'object' || Array.isArray(slots)) continue;
    const outSlots: Record<string, Slot> = {};
    for (const [k, v] of Object.entries(slots as Record<string, unknown>)) {
      if (!k || !v || typeof v !== 'object') continue;
      const rec = v as { effortByModel?: unknown; fastByModel?: unknown };
      const effortByModel: Record<string, string> = {};
      if (rec.effortByModel && typeof rec.effortByModel === 'object' && !Array.isArray(rec.effortByModel)) {
        for (const [mid, eff] of Object.entries(rec.effortByModel as Record<string, unknown>)) {
          if (mid && typeof eff === 'string' && eff.length > 0) effortByModel[mid] = eff;
        }
      }
      const fastByModel: Record<string, boolean | 'ultrafast'> = {};
      if (rec.fastByModel && typeof rec.fastByModel === 'object' && !Array.isArray(rec.fastByModel)) {
        for (const [mid, fb] of Object.entries(rec.fastByModel as Record<string, unknown>)) {
          if (mid && (typeof fb === 'boolean' || fb === 'ultrafast')) fastByModel[mid] = fb;
        }
      }
      if (Object.keys(effortByModel).length === 0 && Object.keys(fastByModel).length === 0) continue;
      outSlots[k] = { effortByModel, fastByModel };
    }
    if (Object.keys(outSlots).length > 0) out[deviceId] = outSlots;
  }
  return out;
}

function cloneMap(map: MemoryMap): MemoryMap {
  return JSON.parse(JSON.stringify(map)) as MemoryMap;
}

/** 磁盘快照加上这次打开里已经改过、但还没和磁盘合并的写入与删除。 */
function overlay(disk: MemoryMap, patch: MemoryMap, deletes: ReadonlySet<string>): MemoryMap {
  const next = cloneMap(disk);
  for (const id of deletes) {
    const [deviceId, key, field, modelId] = id.split('\0');
    const targetSlot = deviceId && key && modelId ? next[deviceId]?.[key] : undefined;
    if (!targetSlot || (field !== 'effort' && field !== 'fast')) continue;
    delete targetSlot[field === 'effort' ? 'effortByModel' : 'fastByModel'][modelId];
  }
  for (const [deviceId, slots] of Object.entries(patch)) {
    const device = (next[deviceId] ??= {});
    for (const [key, patchSlot] of Object.entries(slots)) {
      const target = (device[key] ??= { effortByModel: {}, fastByModel: {} });
      Object.assign(target.effortByModel, patchSlot.effortByModel);
      Object.assign(target.fastByModel, patchSlot.fastByModel);
    }
  }
  return prune(next);
}

async function readDisk(account: string): Promise<MemoryMap> {
  try {
    const raw = await AsyncStorage.getItem(storageKey(account));
    return raw ? sanitize(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function enqueue(task: (ticket: number) => Promise<void>): void {
  const ticket = epoch;
  const run = writeChain.then(async () => {
    if (ticket !== epoch) return;
    await task(ticket);
  });
  writeChain = run.catch(() => undefined);
}

function publish(account: string, next: MemoryMap): void {
  const bucket = bucketFor(account);
  if (JSON.stringify(bucket.data) === JSON.stringify(next)) {
    bucket.data = next;
    return;
  }
  bucket.data = next;
  if (account === accountNow()) emit();
}

async function ensureHydrated(account: string, ticket: number): Promise<void> {
  const bucket = bucketFor(account);
  if (bucket.hydrated && bucket.tombstones.size === 0) return;
  const disk = await readDisk(account);
  if (ticket !== epoch) return;
  const current = bucketFor(account);
  publish(account, overlay(disk, current.data, current.tombstones));
  current.tombstones.clear();
  current.hydrated = true;
}

function persist(account: string): void {
  enqueue(async (ticket) => {
    await ensureHydrated(account, ticket);
    if (ticket !== epoch) return;
    try {
      // fire-and-forget:落盘失败(磁盘满等)静默,内存态仍然生效。
      await AsyncStorage.setItem(storageKey(account), JSON.stringify(bucketFor(account).data));
    } catch {
      return;
    }
  });
}

/**
 * 幂等 hydrate:首帧调用,一次性从 AsyncStorage 灌当前账号内存缓存(overlay 合并避免覆盖早期写入)。
 * hydrate 前的读返回 undefined(行显示回落模型默认,数据到齐后自然刷新,不闪 loading)。
 */
export function hydrateDraftModelMemory(): Promise<void> {
  const account = accountNow();
  enqueue(async (ticket) => {
    await ensureHydrated(account, ticket);
  });
  return writeChain;
}

function getSlot(
  bucket: Bucket,
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  create: boolean,
): Slot | undefined {
  let slots = bucket.data[deviceId];
  if (!slots) {
    if (!create) return undefined;
    slots = {};
    bucket.data[deviceId] = slots;
  }
  const k = slotKey(agent, providerId);
  let slot = slots[k];
  if (!slot && create) {
    slot = { effortByModel: {}, fastByModel: {} };
    slots[k] = slot;
  }
  return slot;
}

function dropEmpty(bucket: Bucket, deviceId: string, agent: AgentKind, providerId: string, value: Slot): void {
  if (!isEmptySlot(value)) return;
  const slots = bucket.data[deviceId];
  if (!slots) return;
  delete slots[slotKey(agent, providerId)];
  if (Object.keys(slots).length === 0) delete bucket.data[deviceId];
}

function located(deviceId: string, providerId: string, modelId: string): { account: string; bucket: Bucket } | null {
  if (!deviceId || !providerId || !modelId) return null;
  const account = accountNow();
  return { account, bucket: bucketFor(account) };
}

function clearField(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  modelId: string,
  field: 'effort' | 'fast',
): void {
  const place = located(deviceId, providerId, modelId);
  if (!place) return;
  const id = tombstoneId(deviceId, agent, providerId, field, modelId);
  const value = getSlot(place.bucket, deviceId, agent, providerId, false);
  const record = field === 'effort' ? value?.effortByModel : value?.fastByModel;
  const had = record?.[modelId] !== undefined;
  if (!had && place.bucket.hydrated && !place.bucket.tombstones.has(id)) return;
  if (record) delete record[modelId];
  if (value) dropEmpty(place.bucket, deviceId, agent, providerId, value);
  place.bucket.tombstones.add(id);
  emit();
  persist(place.account);
}

/** 取某被控设备的草稿记忆读写器(注入模型选择列表)。deviceId 空 → 全 no-op/undefined。 */
export function draftModelMemoryFor(deviceId: string): MobileModelMemoryAccessors {
  let accessors = accessorsByDevice.get(deviceId);
  if (!accessors) {
    accessors = {
      clearEffort: (agent, providerId, modelId) => {
        clearField(deviceId, agent, providerId, modelId, 'effort');
      },
      clearFast: (agent, providerId, modelId) => {
        clearField(deviceId, agent, providerId, modelId, 'fast');
      },
      getEffort: (agent, providerId, modelId) => {
        const place = located(deviceId, providerId, modelId);
        return place ? getSlot(place.bucket, deviceId, agent, providerId, false)?.effortByModel[modelId] : undefined;
      },
      setEffort: (agent, providerId, modelId, effort) => {
        const place = located(deviceId, providerId, modelId);
        if (!place || !effort) return;
        const slot = getSlot(place.bucket, deviceId, agent, providerId, true)!;
        if (slot.effortByModel[modelId] === effort) return;
        slot.effortByModel[modelId] = effort;
        place.bucket.tombstones.delete(tombstoneId(deviceId, agent, providerId, 'effort', modelId));
        emit();
        persist(place.account);
      },
      getFast: (agent, providerId, modelId) => {
        const place = located(deviceId, providerId, modelId);
        return place ? getSlot(place.bucket, deviceId, agent, providerId, false)?.fastByModel[modelId] : undefined;
      },
      setFast: (agent, providerId, modelId, enabled) => {
        const place = located(deviceId, providerId, modelId);
        if (!place) return;
        const slot = getSlot(place.bucket, deviceId, agent, providerId, true)!;
        if (slot.fastByModel[modelId] === enabled) return;
        slot.fastByModel[modelId] = enabled;
        place.bucket.tombstones.delete(tombstoneId(deviceId, agent, providerId, 'fast', modelId));
        emit();
        persist(place.account);
      },
    };
    accessorsByDevice.set(deviceId, accessors);
  }
  return accessors;
}

subscribeMobileAuthOwner(() => {
  epoch += 1;
  buckets.clear();
  accessorsByDevice.clear();
  writeChain = Promise.resolve();
  emit();
});

/** 测试用 —— 重置内存态(不清 AsyncStorage,由测试 mock 自理)。进行中的落盘会被作废。 */
export function __resetForTest(): void {
  epoch += 1;
  buckets.clear();
  accessorsByDevice.clear();
  writeChain = Promise.resolve();
  version = 0;
}

export function __flushForTest(): Promise<void> {
  return writeChain;
}

export function __storageKeyFor(account: string): string {
  return storageKey(account);
}

export const __STORAGE_KEY = STORAGE_KEY;
