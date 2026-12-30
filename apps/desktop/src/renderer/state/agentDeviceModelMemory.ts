import { useSyncExternalStore } from 'react';
import {
  recordHostDefaultsImportAction,
  runAsStorageEventSync,
} from './hostDefaultsImportReplay';

import type { ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';

const STORAGE_KEY = 'xdt:agentDeviceModelMemory:v1';

interface Slot {
  effortByModel: Record<string, Effort>;
  fastByModel: Record<string, boolean | 'ultrafast'>;
  thinkingByModel: Record<string, boolean>;
}

type MemoryMap = Record<string, Record<string, Slot>>;

export type AgentDeviceModelMemorySnapshot = Record<
  string,
  {
    effortByModel: Record<string, string>;
    fastByModel: Record<string, boolean | 'ultrafast'>;
    thinkingByModel: Record<string, boolean>;
  }
>;

type SlotField = keyof Slot;

let activeDataOwnerId: string | null = null;

function storageKey(): string {
  return activeDataOwnerId
    ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}`
    : STORAGE_KEY;
}

function slotKey(agent: AgentKind, providerId: string): string {
  return `${agent}:${providerId}`;
}

function sanitizeRecord<T extends string | boolean>(
  raw: unknown,
  valid: (value: unknown) => value is T,
): Record<string, T> {
  const out: Record<string, T> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (model && valid(value)) out[model] = value;
  }
  return out;
}

const isEffort = (value: unknown): value is Effort =>
  typeof value === 'string' && value.length > 0;
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

function isEmptySlot(slot: Slot): boolean {
  return (
    Object.keys(slot.effortByModel).length === 0 &&
    Object.keys(slot.fastByModel).length === 0 &&
    Object.keys(slot.thinkingByModel).length === 0
  );
}

function sanitize(raw: unknown): MemoryMap {
  const out: MemoryMap = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [deviceId, slots] of Object.entries(raw as Record<string, unknown>)) {
    if (!deviceId || !slots || typeof slots !== 'object' || Array.isArray(slots)) continue;
    const bySlot: Record<string, Slot> = {};
    for (const [key, value] of Object.entries(slots as Record<string, unknown>)) {
      if (!key || !value || typeof value !== 'object') continue;
      const rec = value as Partial<Record<SlotField, unknown>>;
      const slot: Slot = {
        effortByModel: sanitizeRecord(rec.effortByModel, isEffort),
        fastByModel: sanitizeRecord(rec.fastByModel, (value): value is boolean | 'ultrafast' =>
          isBoolean(value) || value === 'ultrafast'),
        thinkingByModel: sanitizeRecord(rec.thinkingByModel, isBoolean),
      };
      if (!isEmptySlot(slot)) bySlot[key] = slot;
    }
    if (Object.keys(bySlot).length > 0) out[deviceId] = bySlot;
  }
  return out;
}

let cache: MemoryMap | null = null;

interface PendingOp {
  deviceId: string;
  agent: AgentKind;
  providerId: string;
  model: string;
  field: SlotField;
  value: Slot[SlotField][string] | undefined;
}

const pendingOpsByStorageKey = new Map<string, PendingOp[]>();

function applyMutation(map: MemoryMap, op: PendingOp): MemoryMap {
  const key = slotKey(op.agent, op.providerId);
  const device = map[op.deviceId] ?? {};
  const slot = device[key] ?? { effortByModel: {}, fastByModel: {}, thinkingByModel: {} };
  if (slot[op.field][op.model] === op.value) return map;
  const nextField = { ...slot[op.field] } as Record<string, Slot[SlotField][string]>;
  if (op.value === undefined) delete nextField[op.model];
  else nextField[op.model] = op.value;
  const nextSlot = { ...slot, [op.field]: nextField } as Slot;
  const nextDevice = { ...device };
  if (isEmptySlot(nextSlot)) delete nextDevice[key];
  else nextDevice[key] = nextSlot;
  const next = { ...map };
  if (Object.keys(nextDevice).length === 0) delete next[op.deviceId];
  else next[op.deviceId] = nextDevice;
  return next;
}

function replayPendingOps(key: string, base: MemoryMap): MemoryMap {
  const ops = pendingOpsByStorageKey.get(key);
  if (!ops || ops.length === 0) return base;
  let next = base;
  for (const op of ops) next = applyMutation(next, op);
  return next;
}

function loadFromStorage(): MemoryMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey());
    return raw ? sanitize(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function load(): MemoryMap {
  if (!cache) cache = replayPendingOps(storageKey(), loadFromStorage());
  return cache;
}

function freshMap(): MemoryMap {
  if (typeof window === 'undefined') return load();
  const key = storageKey();
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return load();
  }
  if (raw === null) return replayPendingOps(key, {});
  try {
    return replayPendingOps(key, sanitize(JSON.parse(raw)));
  } catch {
    return load();
  }
}

const listeners = new Set<() => void>();
let version = 0;
function emit(): void {
  version++;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function getVersion(): number {
  return version;
}

export function useAgentDeviceModelMemoryVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

export function subscribeAgentDeviceModelMemory(listener: () => void): () => void {
  return subscribe(listener);
}

function persist(next: MemoryMap, op: PendingOp): void {
  const key = storageKey();
  cache = next;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
      pendingOpsByStorageKey.delete(key);
    } catch {
      const existing = pendingOpsByStorageKey.get(key) ?? [];
      const filtered = existing.filter(
        (item) =>
          !(
            item.deviceId === op.deviceId &&
            item.agent === op.agent &&
            item.providerId === op.providerId &&
            item.model === op.model &&
            item.field === op.field
          ),
      );
      pendingOpsByStorageKey.set(key, [...filtered, op]);
    }
  }
  emit();
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const onStorage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key !== null && event.key !== storageKey()) return;
    cache = replayPendingOps(storageKey(), loadFromStorage());
    runAsStorageEventSync(emit);
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

function readSlot(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): Slot | undefined {
  if (!deviceId || !providerId || !model) return undefined;
  return load()[deviceId]?.[slotKey(agent, providerId)];
}

function writeValue<F extends SlotField>(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
  field: F,
  value: Slot[F][string] | undefined,
): void {
  if (!deviceId || !providerId || !model) return;
  const op: PendingOp = { deviceId, agent, providerId, model, field, value };
  const map = freshMap();
  const next = applyMutation(map, op);
  if (next === map && !pendingOpsByStorageKey.has(storageKey())) return;
  persist(next, op);
  recordHostDefaultsImportAction(() => writeValue(deviceId, agent, providerId, model, field, value));
}

export function getAgentDeviceModelEffort(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): Effort | undefined {
  return readSlot(deviceId, agent, providerId, model)?.effortByModel[model];
}

export function setAgentDeviceModelEffort(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
  effort: Effort,
): void {
  if (!effort) return;
  writeValue(deviceId, agent, providerId, model, 'effortByModel', effort);
}

export function clearAgentDeviceModelEffort(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): void {
  writeValue(deviceId, agent, providerId, model, 'effortByModel', undefined);
}

export function getAgentDeviceModelFast(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): boolean | 'ultrafast' | undefined {
  return readSlot(deviceId, agent, providerId, model)?.fastByModel[model];
}

export function setAgentDeviceModelFast(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
  enabled: boolean | 'ultrafast',
): void {
  writeValue(deviceId, agent, providerId, model, 'fastByModel', enabled);
}

export function clearAgentDeviceModelFast(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): void {
  writeValue(deviceId, agent, providerId, model, 'fastByModel', undefined);
}

export function getAgentDeviceModelThinking(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
): boolean | undefined {
  return readSlot(deviceId, agent, providerId, model)?.thinkingByModel[model];
}

export function setAgentDeviceModelThinking(
  deviceId: string,
  agent: AgentKind,
  providerId: string,
  model: string,
  enabled: boolean,
): void {
  writeValue(deviceId, agent, providerId, model, 'thinkingByModel', enabled);
}

export function snapshotAgentDeviceModelMemory(
  deviceId: string,
): AgentDeviceModelMemorySnapshot | undefined {
  const device = deviceId ? load()[deviceId] : undefined;
  if (!device) return undefined;
  const out: AgentDeviceModelMemorySnapshot = {};
  for (const [key, slot] of Object.entries(device)) {
    out[key] = {
      effortByModel: { ...slot.effortByModel },
      fastByModel: { ...slot.fastByModel },
      thinkingByModel: { ...slot.thinkingByModel },
    };
  }
  return out;
}

export function snapshotAllAgentDeviceModelMemoryForOwner(
  ownerId: string | null,
): Record<string, AgentDeviceModelMemorySnapshot> | null {
  if (activeDataOwnerId !== ownerId) return null;
  const map = freshMap();
  const out: Record<string, AgentDeviceModelMemorySnapshot> = {};
  for (const [deviceId, device] of Object.entries(map)) {
    const slots: AgentDeviceModelMemorySnapshot = {};
    for (const [key, slot] of Object.entries(device)) {
      slots[key] = {
        effortByModel: { ...slot.effortByModel },
        fastByModel: { ...slot.fastByModel },
        thinkingByModel: { ...slot.thinkingByModel },
      };
    }
    if (Object.keys(slots).length > 0) out[deviceId] = slots;
  }
  return out;
}

const accessorsByDevice = new Map<string, ModelMemoryAccessors>();

export function agentDeviceModelMemoryAccessors(deviceId: string): ModelMemoryAccessors {
  let accessors = accessorsByDevice.get(deviceId);
  if (!accessors) {
    accessors = {
      getEffort: (agent, providerId, model) =>
        getAgentDeviceModelEffort(deviceId, agent, providerId, model),
      setEffort: (agent, providerId, model, effort) =>
        setAgentDeviceModelEffort(deviceId, agent, providerId, model, effort),
      setChoice: (agent, providerId, model, effort) =>
        setAgentDeviceModelEffort(deviceId, agent, providerId, model, effort),
      getFast: (agent, providerId, model) =>
        getAgentDeviceModelFast(deviceId, agent, providerId, model),
      setFast: (agent, providerId, model, enabled) =>
        setAgentDeviceModelFast(deviceId, agent, providerId, model, enabled),
      getThinking: (agent, providerId, model) =>
        getAgentDeviceModelThinking(deviceId, agent, providerId, model),
      setThinking: (agent, providerId, model, enabled) =>
        setAgentDeviceModelThinking(deviceId, agent, providerId, model, enabled),
      clearThinking: (agent, providerId, model) =>
        writeValue(deviceId, agent, providerId, model, 'thinkingByModel', undefined),
      clearEffort: (agent, providerId, model) =>
        clearAgentDeviceModelEffort(deviceId, agent, providerId, model),
      clearFast: (agent, providerId, model) =>
        clearAgentDeviceModelFast(deviceId, agent, providerId, model),
    };
    accessorsByDevice.set(deviceId, accessors);
  }
  return accessors;
}

export function setAgentDeviceModelMemoryOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  cache = null;
  emit();
}

export function applyHostAgentDeviceModelMemory(ownerId: string | null, raw: unknown): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId !== normalized) return;
  if (raw === undefined) return;
  if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) return;
  const next = sanitize(raw ?? {});
  const current = load();
  if (JSON.stringify(current) === JSON.stringify(next)) return;
  const key = storageKey();
  if (typeof window !== 'undefined') {
    try {
      if (Object.keys(next).length === 0) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(next));
    } catch {
    }
  }
  pendingOpsByStorageKey.delete(key);
  cache = next;
  emit();
}

export function __resetForTest(): void {
  const keyBeforeReset = storageKey();
  cache = null;
  pendingOpsByStorageKey.clear();
  accessorsByDevice.clear();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(keyBeforeReset);
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
    }
  }
  activeDataOwnerId = null;
}

export const __STORAGE_KEY = STORAGE_KEY;
