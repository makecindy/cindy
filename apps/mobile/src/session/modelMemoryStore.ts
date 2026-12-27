import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { AgentKind } from '@cindy/model-providers/types';

export type ModelMemoryAgent = AgentKind | 'acp';
export type ModelMemoryFast = boolean | 'ultrafast';
export type ModelMemoryField = 'effort' | 'fast';

export interface ModelMemoryWriteOptions {
  localOnly?: boolean;
}

export interface MobileModelMemoryAccessors {
  getEffort(agent: ModelMemoryAgent, providerId: string, modelId: string): string | undefined;
  setEffort(agent: ModelMemoryAgent, providerId: string, modelId: string, effort: string, options?: ModelMemoryWriteOptions): void;
  clearEffort(agent: ModelMemoryAgent, providerId: string, modelId: string, recommended?: string): void;
  getFast(agent: ModelMemoryAgent, providerId: string, modelId: string): ModelMemoryFast | undefined;
  setFast(agent: ModelMemoryAgent, providerId: string, modelId: string, enabled: ModelMemoryFast, options?: ModelMemoryWriteOptions): void;
  clearFast(agent: ModelMemoryAgent, providerId: string, modelId: string, recommended?: ModelMemoryFast): void;
  changedAt?(field: ModelMemoryField, agent: ModelMemoryAgent, providerId: string, modelId: string): number;
}

interface FieldValue {
  effort: string;
  fast: ModelMemoryFast;
}

interface Slot {
  effortByModel: Record<string, string>;
  fastByModel: Record<string, ModelMemoryFast>;
  effortChangedAt: Record<string, number>;
  fastChangedAt: Record<string, number>;
}

type MemoryMap = Record<string, Record<string, Slot>>;

interface Bucket {
  data: MemoryMap;
  tombstones: Set<string>;
  hydrated: boolean;
}

export interface ModelMemoryStore {
  useVersion(): number;
  hydrate(): Promise<void>;
  forDevice(deviceId: string): MobileModelMemoryAccessors;
  storageKeyFor(account: string): string;
  resetForTest(): void;
  flushForTest(): Promise<void>;
}

let lastChange = 0;

function nextChange(): number {
  lastChange = Math.max(Date.now(), lastChange + 1);
  return lastChange;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isEffort = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isFast = (value: unknown): value is ModelMemoryFast => typeof value === 'boolean' || value === 'ultrafast';
const isChangeTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function valuesIn<F extends ModelMemoryField>(slot: Slot, field: F): Record<string, FieldValue[F]> {
  return (field === 'effort' ? slot.effortByModel : slot.fastByModel) as Record<string, FieldValue[F]>;
}

function changesIn(slot: Slot, field: ModelMemoryField): Record<string, number> {
  return field === 'effort' ? slot.effortChangedAt : slot.fastChangedAt;
}

function emptySlot(): Slot {
  return { effortByModel: {}, fastByModel: {}, effortChangedAt: {}, fastChangedAt: {} };
}

function isEmptySlot(slot: Slot): boolean {
  return Object.keys(slot.effortByModel).length === 0 && Object.keys(slot.fastByModel).length === 0;
}

function slotKey(agent: ModelMemoryAgent, providerId: string): string {
  return `${agent}:${providerId}`;
}

function tombstoneId(
  deviceId: string,
  agent: ModelMemoryAgent,
  providerId: string,
  field: ModelMemoryField,
  modelId: string,
): string {
  return `${deviceId}\0${slotKey(agent, providerId)}\0${field}\0${modelId}`;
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

function readEntries<T>(raw: unknown, accept: (value: unknown) => value is T): Record<string, T> {
  const out: Record<string, T> = {};
  if (!isRecord(raw)) return out;
  for (const [modelId, value] of Object.entries(raw)) {
    if (modelId && accept(value)) out[modelId] = value;
  }
  return out;
}

function sanitize(raw: unknown): MemoryMap {
  if (!isRecord(raw)) return {};
  const out: MemoryMap = {};
  for (const [deviceId, slots] of Object.entries(raw)) {
    if (!isRecord(slots)) continue;
    const outSlots: Record<string, Slot> = {};
    for (const [key, slot] of Object.entries(slots)) {
      if (!isRecord(slot)) continue;
      outSlots[key] = {
        effortByModel: readEntries(slot.effortByModel, isEffort),
        fastByModel: readEntries(slot.fastByModel, isFast),
        effortChangedAt: readEntries(slot.effortChangedAt, isChangeTime),
        fastChangedAt: readEntries(slot.fastChangedAt, isChangeTime),
      };
    }
    out[deviceId] = outSlots;
  }
  return prune(out);
}

function changeTimes(map: MemoryMap): number[] {
  const times: number[] = [];
  for (const slots of Object.values(map)) {
    for (const slot of Object.values(slots)) {
      times.push(...Object.values(slot.effortChangedAt), ...Object.values(slot.fastChangedAt));
    }
  }
  return times;
}

function advanceClock(map: MemoryMap): void {
  for (const at of changeTimes(map)) lastChange = Math.max(lastChange, at);
}

function moveChangesAfter(pending: MemoryMap, earlier: MemoryMap): void {
  const stored = changeTimes(earlier);
  const waiting = changeTimes(pending);
  if (stored.length === 0 || waiting.length === 0) return;
  const shift = Math.max(...stored) + 1 - Math.min(...waiting);
  if (shift <= 0) return;
  for (const slots of Object.values(pending)) {
    for (const slot of Object.values(slots)) {
      for (const changes of [slot.effortChangedAt, slot.fastChangedAt]) {
        for (const modelId of Object.keys(changes)) changes[modelId] = changes[modelId]! + shift;
      }
    }
  }
}

function overlay(disk: MemoryMap, patch: MemoryMap, deletes: ReadonlySet<string>): MemoryMap {
  const next = JSON.parse(JSON.stringify(disk)) as MemoryMap;
  for (const id of deletes) {
    const [deviceId, key, field, modelId] = id.split('\0');
    const slot = deviceId && key && modelId ? next[deviceId]?.[key] : undefined;
    if (!slot || (field !== 'effort' && field !== 'fast')) continue;
    delete valuesIn(slot, field)[modelId!];
    delete changesIn(slot, field)[modelId!];
  }
  for (const [deviceId, slots] of Object.entries(patch)) {
    const device = (next[deviceId] ??= {});
    for (const [key, slot] of Object.entries(slots)) {
      const target = (device[key] ??= emptySlot());
      Object.assign(target.effortByModel, slot.effortByModel);
      Object.assign(target.fastByModel, slot.fastByModel);
      Object.assign(target.effortChangedAt, slot.effortChangedAt);
      Object.assign(target.fastChangedAt, slot.fastChangedAt);
    }
  }
  return prune(next);
}

function accountNow(): string {
  return getMobileAuthOwner().accountKey;
}

export function createModelMemoryStore(
  baseKey: string,
  { forgetOnAccountSwitch = false }: { forgetOnAccountSwitch?: boolean } = {},
): ModelMemoryStore {
  const buckets = new Map<string, Bucket>();
  const accessorsByDevice = new Map<string, MobileModelMemoryAccessors>();
  const listeners = new Set<() => void>();
  let writeChain: Promise<void> = Promise.resolve();
  let epoch = 0;
  let version = 0;

  const emit = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getVersion = () => version;

  const storageKeyFor = (account: string) => (account ? `${baseKey}:${encodeURIComponent(account)}` : baseKey);

  const bucketFor = (account: string): Bucket => {
    let bucket = buckets.get(account);
    if (!bucket) {
      bucket = { data: {}, tombstones: new Set(), hydrated: false };
      buckets.set(account, bucket);
    }
    return bucket;
  };

  const readDisk = async (account: string): Promise<MemoryMap> => {
    try {
      const raw = await AsyncStorage.getItem(storageKeyFor(account));
      return raw ? sanitize(JSON.parse(raw)) : {};
    } catch {
      return {};
    }
  };

  const enqueue = (task: (ticket: number) => Promise<void>) => {
    const ticket = epoch;
    const run = writeChain.then(async () => {
      if (ticket !== epoch) return;
      await task(ticket);
    });
    writeChain = run.catch(() => undefined);
  };

  const ensureHydrated = async (account: string, ticket: number) => {
    if (bucketFor(account).hydrated) return;
    const disk = await readDisk(account);
    if (ticket !== epoch) return;
    const bucket = bucketFor(account);
    moveChangesAfter(bucket.data, disk);
    const next = overlay(disk, bucket.data, bucket.tombstones);
    const changed = JSON.stringify(bucket.data) !== JSON.stringify(next);
    advanceClock(next);
    bucket.data = next;
    bucket.tombstones.clear();
    bucket.hydrated = true;
    if (changed && account === accountNow()) emit();
  };

  const persist = (account: string) => {
    enqueue(async (ticket) => {
      await ensureHydrated(account, ticket);
      if (ticket !== epoch) return;
      try {
        await AsyncStorage.setItem(storageKeyFor(account), JSON.stringify(bucketFor(account).data));
      } catch {
        return;
      }
    });
  };

  const locate = (deviceId: string, providerId: string, modelId: string) => {
    if (!deviceId || !providerId || !modelId) return null;
    const account = accountNow();
    return { account, bucket: bucketFor(account) };
  };

  const slotAt = (deviceId: string, agent: ModelMemoryAgent, providerId: string, modelId: string) =>
    locate(deviceId, providerId, modelId)?.bucket.data[deviceId]?.[slotKey(agent, providerId)];

  const write = <F extends ModelMemoryField>(
    deviceId: string,
    agent: ModelMemoryAgent,
    providerId: string,
    modelId: string,
    field: F,
    value: FieldValue[F],
  ) => {
    const place = locate(deviceId, providerId, modelId);
    if (!place) return;
    const slot = ((place.bucket.data[deviceId] ??= {})[slotKey(agent, providerId)] ??= emptySlot());
    const values = valuesIn(slot, field);
    const changes = changesIn(slot, field);
    if (values[modelId] === value && changes[modelId] === lastChange) return;
    values[modelId] = value;
    changes[modelId] = nextChange();
    place.bucket.tombstones.delete(tombstoneId(deviceId, agent, providerId, field, modelId));
    emit();
    persist(place.account);
  };

  const clear = (
    deviceId: string,
    agent: ModelMemoryAgent,
    providerId: string,
    modelId: string,
    field: ModelMemoryField,
  ) => {
    const place = locate(deviceId, providerId, modelId);
    if (!place) return;
    const slots = place.bucket.data[deviceId];
    const slot = slots?.[slotKey(agent, providerId)];
    const had = slot !== undefined && valuesIn(slot, field)[modelId] !== undefined;
    if (!had && place.bucket.hydrated) return;
    if (slots && slot) {
      delete valuesIn(slot, field)[modelId];
      delete changesIn(slot, field)[modelId];
      if (isEmptySlot(slot)) delete slots[slotKey(agent, providerId)];
      if (Object.keys(slots).length === 0) delete place.bucket.data[deviceId];
    }
    if (!place.bucket.hydrated) {
      place.bucket.tombstones.add(tombstoneId(deviceId, agent, providerId, field, modelId));
    }
    emit();
    persist(place.account);
  };

  const forget = () => {
    epoch += 1;
    buckets.clear();
    accessorsByDevice.clear();
    writeChain = Promise.resolve();
  };

  if (forgetOnAccountSwitch) {
    subscribeMobileAuthOwner(() => {
      forget();
      emit();
    });
  }

  return {
    useVersion: function useVersion() {
      return useSyncExternalStore(subscribe, getVersion, getVersion);
    },
    hydrate: () => {
      const account = accountNow();
      enqueue((ticket) => ensureHydrated(account, ticket));
      return writeChain;
    },
    forDevice: (deviceId) => {
      let accessors = accessorsByDevice.get(deviceId);
      if (!accessors) {
        accessors = {
          getEffort: (agent, providerId, modelId) =>
            slotAt(deviceId, agent, providerId, modelId)?.effortByModel[modelId],
          setEffort: (agent, providerId, modelId, effort) => {
            if (effort) write(deviceId, agent, providerId, modelId, 'effort', effort);
          },
          clearEffort: (agent, providerId, modelId) => clear(deviceId, agent, providerId, modelId, 'effort'),
          getFast: (agent, providerId, modelId) =>
            slotAt(deviceId, agent, providerId, modelId)?.fastByModel[modelId],
          setFast: (agent, providerId, modelId, enabled) =>
            write(deviceId, agent, providerId, modelId, 'fast', enabled),
          clearFast: (agent, providerId, modelId) => clear(deviceId, agent, providerId, modelId, 'fast'),
          changedAt: (field, agent, providerId, modelId) => {
            const slot = slotAt(deviceId, agent, providerId, modelId);
            return (slot && changesIn(slot, field)[modelId]) ?? 0;
          },
        };
        accessorsByDevice.set(deviceId, accessors);
      }
      return accessors;
    },
    storageKeyFor,
    resetForTest: () => {
      forget();
      version = 0;
    },
    flushForTest: () => writeChain,
  };
}
