import { useSyncExternalStore } from 'react';
import {
  recordHostDefaultsImportAction,
  runAsStorageEventSync,
  runWithHostDefaultsImportRecord,
} from './hostDefaultsImportReplay';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';

const STORAGE_KEY = 'xdt:providerModelMemory:v2';
const LEGACY_STORAGE_KEY_V1 = 'xdt:providerModelMemory:v1';
import { MODEL_PRESET_SLOT_ID } from './modelConfigCopy';
export { MODEL_PRESET_SLOT_ID };

let activeDataOwnerId: string | null = null;

function ownerStorageKey(ownerId: string): string {
  return `${STORAGE_KEY}:${encodeURIComponent(ownerId)}`;
}

function storageKey(): string {
  return activeDataOwnerId ? ownerStorageKey(activeDataOwnerId) : STORAGE_KEY;
}

interface ProviderMemory {
  lastModel: string;
  effortByModel: Record<string, Effort>;
  fastByModel: Record<string, boolean | 'ultrafast'>;
  thinkingByModel: Record<string, boolean>;
}

export interface ProviderModelChoice {
  model: string;
  effort: Effort;
}

function keyOf(agent: AgentKind, providerId: string): string {
  return `${agent}:${providerId}`;
}

function presetKeyOf(agent: AgentKind): string {
  return keyOf(agent, MODEL_PRESET_SLOT_ID);
}

function agentOfSlotKey(key: string): AgentKind | undefined {
  const sep = key.indexOf(':');
  if (sep <= 0) return undefined;
  const agent = key.slice(0, sep);
  return agent === 'claude-code' || agent === 'codex' || agent === 'pi' ? agent : undefined;
}

function backfillGlobalPresets(map: Record<string, ProviderMemory>): Record<string, ProviderMemory> {
  const presetEffort = new Map<string, Record<string, Effort>>();
  const presetFast = new Map<string, Record<string, boolean | 'ultrafast'>>();
  const presetThinking = new Map<string, Record<string, boolean>>();
  for (const [key, slot] of Object.entries(map)) {
    const agent = agentOfSlotKey(key);
    if (!agent) continue;
    if (key.slice(key.indexOf(':') + 1) === MODEL_PRESET_SLOT_ID) continue;
    const presetKey = presetKeyOf(agent);
    const effort = presetEffort.get(presetKey) ?? {};
    for (const [model, value] of Object.entries(slot.effortByModel)) {
      if (!(model in effort)) effort[model] = value;
    }
    const fast = presetFast.get(presetKey) ?? {};
    for (const [model, value] of Object.entries(slot.fastByModel)) {
      if (!(model in fast)) fast[model] = value;
    }
    const thinking = presetThinking.get(presetKey) ?? {};
    for (const [model, value] of Object.entries(slot.thinkingByModel)) {
      if (!(model in thinking)) thinking[model] = value;
    }
    presetEffort.set(presetKey, effort);
    presetFast.set(presetKey, fast);
    presetThinking.set(presetKey, thinking);
  }
  const out: Record<string, ProviderMemory> = { ...map };
  let changed = false;
  const merge = (
    target: Record<string, Effort | boolean>,
    source: Record<string, Effort | boolean> | undefined,
  ): boolean => {
    let touched = false;
    if (!source) return touched;
    for (const [model, value] of Object.entries(source)) {
      if (model in target) continue;
      target[model] = value;
      touched = true;
    }
    return touched;
  };
  for (const [presetKey, effort] of presetEffort) {
    const existing = out[presetKey];
    const nextEffort: Record<string, Effort> = { ...(existing?.effortByModel ?? {}) };
    const nextFast: Record<string, boolean | 'ultrafast'> = { ...(existing?.fastByModel ?? {}) };
    const nextThinking: Record<string, boolean> = { ...(existing?.thinkingByModel ?? {}) };
    let touched = merge(nextEffort, effort);
    touched = merge(nextFast, presetFast.get(presetKey)) || touched;
    touched = merge(nextThinking, presetThinking.get(presetKey)) || touched;
    if (!touched) continue;
    out[presetKey] = {
      lastModel: existing?.lastModel ?? '',
      effortByModel: nextEffort,
      fastByModel: nextFast,
      thinkingByModel: nextThinking,
    };
    changed = true;
  }
  return changed ? out : map;
}

function readMap(raw: unknown): Record<string, ProviderMemory> {
  return backfillGlobalPresets(sanitize(raw));
}

function sanitize(raw: unknown): Record<string, ProviderMemory> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, ProviderMemory> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== 'object') continue;
    const rec = v as {
      lastModel?: unknown;
      effortByModel?: unknown;
      fastByModel?: unknown;
      thinkingByModel?: unknown;
    };
    const effortByModel: Record<string, Effort> = {};
    if (
      rec.effortByModel &&
      typeof rec.effortByModel === 'object' &&
      !Array.isArray(rec.effortByModel)
    ) {
      for (const [mid, eff] of Object.entries(rec.effortByModel as Record<string, unknown>)) {
        if (mid && typeof eff === 'string' && eff.length > 0) effortByModel[mid] = eff as Effort;
      }
    }
    const fastByModel: Record<string, boolean | 'ultrafast'> = {};
    if (rec.fastByModel && typeof rec.fastByModel === 'object' && !Array.isArray(rec.fastByModel)) {
      for (const [mid, fb] of Object.entries(rec.fastByModel as Record<string, unknown>)) {
        if (mid && (typeof fb === 'boolean' || fb === 'ultrafast')) fastByModel[mid] = fb;
      }
    }
    const thinkingByModel: Record<string, boolean> = {};
    if (
      rec.thinkingByModel &&
      typeof rec.thinkingByModel === 'object' &&
      !Array.isArray(rec.thinkingByModel)
    ) {
      for (const [mid, tb] of Object.entries(rec.thinkingByModel as Record<string, unknown>)) {
        if (mid && typeof tb === 'boolean') thinkingByModel[mid] = tb;
      }
    }
    if (
      !(typeof rec.lastModel === 'string' && rec.lastModel.length > 0) &&
      Object.keys(effortByModel).length === 0 &&
      Object.keys(fastByModel).length === 0 &&
      Object.keys(thinkingByModel).length === 0
    )
      continue;
    out[k] = {
      lastModel: typeof rec.lastModel === 'string' ? rec.lastModel : '',
      effortByModel,
      fastByModel,
      thinkingByModel,
    };
  }
  return out;
}

function migrateV1(raw: unknown): Record<string, ProviderMemory> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, ProviderMemory> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== 'object') continue;
    const model = (v as { model?: unknown }).model;
    const effort = (v as { effort?: unknown }).effort;
    if (
      typeof model === 'string' &&
      model.length > 0 &&
      typeof effort === 'string' &&
      effort.length > 0
    ) {
      out[k] = {
        lastModel: model,
        effortByModel: { [model]: effort as Effort },
        fastByModel: {},
        thinkingByModel: {},
      };
    }
  }
  return out;
}

function migrateLegacyToOwner(ownerId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const scopedKey = ownerStorageKey(ownerId);
    if (window.localStorage.getItem(scopedKey) !== null) return;

    const rawV2 = window.localStorage.getItem(STORAGE_KEY);
    const rawV1 = window.localStorage.getItem(LEGACY_STORAGE_KEY_V1);
    const migrated = rawV2
      ? backfillGlobalPresets(sanitize(JSON.parse(rawV2)))
      : rawV1
        ? backfillGlobalPresets(migrateV1(JSON.parse(rawV1)))
        : null;
    if (!migrated) return;

    window.localStorage.setItem(scopedKey, JSON.stringify(migrated));
    if (window.localStorage.getItem(scopedKey) === null) return;
    window.localStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(LEGACY_STORAGE_KEY_V1);
  } catch {
  }
}

let cache: Record<string, ProviderMemory> | null = null;

type ProviderMemoryOp =
  | {
      kind: 'set-effort';
      agent: AgentKind;
      providerId: string;
      model: string;
      effort: Effort;
    }
  | { kind: 'set-last-model'; agent: AgentKind; providerId: string; model: string }
  | { kind: 'set-fast'; agent: AgentKind; providerId: string; model: string; enabled: boolean | 'ultrafast' }
  | { kind: 'set-thinking'; agent: AgentKind; providerId: string; model: string; enabled: boolean }
  | { kind: 'clear-effort'; agent: AgentKind; providerId: string; model: string }
  | { kind: 'clear-fast'; agent: AgentKind; providerId: string; model: string }
  | { kind: 'clear-thinking'; agent: AgentKind; providerId: string; model: string };

interface PendingProviderMemoryOp {
  op: ProviderMemoryOp;
  baseline: {
    providerValue: Effort | boolean | undefined;
    lastModel: string;
    presetValue: Effort | boolean | undefined;
    clearedSlots?: Record<string, Effort | boolean | undefined>;
  };
  conflictKey: string;
}

const pendingOpsByStorageKey = new Map<string, PendingProviderMemoryOp[]>();
const MAX_PENDING_OPS_PER_KEY = 100;

function sameRecord<T extends string | boolean>(
  left: Record<string, T>,
  right: Record<string, T>,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => left[key] === right[key]);
}

function sameMap(
  left: Record<string, ProviderMemory>,
  right: Record<string, ProviderMemory>,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => {
      const a = left[key];
      const b = right[key];
      return Boolean(
        a &&
        b &&
        a.lastModel === b.lastModel &&
        sameRecord(a.effortByModel, b.effortByModel) &&
        sameRecord(a.fastByModel, b.fastByModel) &&
        sameRecord(a.thinkingByModel, b.thinkingByModel),
      );
    })
  );
}

function clearedSourceValues(
  map: Record<string, ProviderMemory>,
  op: ProviderMemoryOp,
): {
  nextSlots: Record<string, ProviderMemory>;
  values: Record<string, Effort | boolean | undefined>;
} {
  const field = op.kind === 'clear-thinking' ? 'thinkingByModel'
    : op.kind === 'clear-effort' ? 'effortByModel' : 'fastByModel';
  const presetKey = presetKeyOf(op.agent);
  const nextSlots: Record<string, ProviderMemory> = {};
  const values: Record<string, Effort | boolean | undefined> = {};
  for (const [key, slot] of Object.entries(map)) {
    if (key === presetKey) continue;
    if (agentOfSlotKey(key) !== op.agent) continue;
    values[key] = slot[field][op.model];
    const nextSlot = withoutModelKey(slot, field, op.model);
    if (nextSlot) nextSlots[key] = nextSlot;
  }
  values[keyOf(op.agent, op.providerId)] ??= map[keyOf(op.agent, op.providerId)]?.[field][op.model];
  return { nextSlots, values };
}

function applyProviderMemoryOp(
  map: Record<string, ProviderMemory>,
  op: ProviderMemoryOp,
): Record<string, ProviderMemory> {
  const providerKey = keyOf(op.agent, op.providerId);
  const provider = map[providerKey];
  if (op.kind === 'set-effort') {
    if (
      provider?.effortByModel[op.model] === op.effort &&
      map[presetKeyOf(op.agent)]?.effortByModel[op.model] === op.effort
    ) {
      return map;
    }
    return {
      ...map,
      [providerKey]: {
        lastModel: provider?.lastModel ?? '',
        effortByModel: { ...(provider?.effortByModel ?? {}), [op.model]: op.effort },
        fastByModel: provider?.fastByModel ?? {},
        thinkingByModel: provider?.thinkingByModel ?? {},
      },
      ...withModelKey(map, presetKeyOf(op.agent), 'effortByModel', op.model, op.effort),
    };
  }
  if (op.kind === 'set-last-model') {
    if (provider?.lastModel === op.model) return map;
    return {
      ...map,
      [providerKey]: {
        lastModel: op.model,
        effortByModel: provider?.effortByModel ?? {},
        fastByModel: provider?.fastByModel ?? {},
        thinkingByModel: provider?.thinkingByModel ?? {},
      },
    };
  }
  if (op.kind === 'set-fast') {
    if (
      provider?.fastByModel?.[op.model] === op.enabled &&
      map[presetKeyOf(op.agent)]?.fastByModel?.[op.model] === op.enabled
    ) {
      return map;
    }
    return {
      ...map,
      [providerKey]: {
        lastModel: provider?.lastModel ?? '',
        effortByModel: provider?.effortByModel ?? {},
        fastByModel: { ...(provider?.fastByModel ?? {}), [op.model]: op.enabled },
        thinkingByModel: provider?.thinkingByModel ?? {},
      },
      ...withModelKey(map, presetKeyOf(op.agent), 'fastByModel', op.model, op.enabled),
    };
  }
  if (op.kind === 'set-thinking') {
    if (
      provider?.thinkingByModel?.[op.model] === op.enabled &&
      map[presetKeyOf(op.agent)]?.thinkingByModel?.[op.model] === op.enabled
    ) {
      return map;
    }
    return {
      ...map,
      [providerKey]: {
        lastModel: provider?.lastModel ?? '',
        effortByModel: provider?.effortByModel ?? {},
        fastByModel: provider?.fastByModel ?? {},
        thinkingByModel: { ...(provider?.thinkingByModel ?? {}), [op.model]: op.enabled },
      },
      ...withModelKey(map, presetKeyOf(op.agent), 'thinkingByModel', op.model, op.enabled),
    };
  }

  const field = op.kind === 'clear-thinking' ? 'thinkingByModel'
    : op.kind === 'clear-effort' ? 'effortByModel' : 'fastByModel';
  const presetKey = presetKeyOf(op.agent);
  const nextProvider = withoutModelKey(provider, field, op.model);
  const nextPreset = withoutModelKey(map[presetKey], field, op.model);
  const cleared = clearedSourceValues(map, op);
  const clearedAny = Object.keys(cleared.nextSlots).length > 0;
  if (!nextProvider && !nextPreset && !clearedAny) return map;
  return {
    ...map,
    ...cleared.nextSlots,
    ...(nextProvider ? { [providerKey]: nextProvider } : {}),
    ...(nextPreset ? { [presetKey]: nextPreset } : {}),
  };
}

function opDimension(op: ProviderMemoryOp): 'effort' | 'fast' | 'thinking' | 'last-model' {
  if (op.kind === 'set-last-model') return 'last-model';
  if (op.kind === 'set-thinking' || op.kind === 'clear-thinking') return 'thinking';
  if (op.kind === 'set-fast' || op.kind === 'clear-fast') return 'fast';
  return 'effort';
}

function opConflictKey(op: ProviderMemoryOp): string {
  if (op.kind === 'set-last-model') return `${keyOf(op.agent, op.providerId)}:last-model`;
  return `${keyOf(op.agent, op.providerId)}:${op.model}:${opDimension(op)}`;
}

function captureOpConflictBaseline(
  map: Record<string, ProviderMemory>,
  op: ProviderMemoryOp,
): PendingProviderMemoryOp['baseline'] {
  const provider = map[keyOf(op.agent, op.providerId)];
  if (op.kind === 'set-last-model') {
    return {
      providerValue: undefined,
      lastModel: provider?.lastModel ?? '',
      presetValue: undefined,
    };
  }
  const preset = map[presetKeyOf(op.agent)];
  if (op.kind === 'clear-effort' || op.kind === 'clear-fast' || op.kind === 'clear-thinking') {
    return {
      providerValue: undefined,
      lastModel: provider?.lastModel ?? '',
      presetValue: op.kind === 'clear-thinking' ? preset?.thinkingByModel[op.model] : op.kind === 'clear-fast'
        ? preset?.fastByModel[op.model]
        : preset?.effortByModel[op.model],
      clearedSlots: clearedSourceValues(map, op).values,
    };
  }
  if (opDimension(op) === 'thinking') {
    return {
      providerValue: provider?.thinkingByModel[op.model],
      lastModel: provider?.lastModel ?? '',
      presetValue: preset?.thinkingByModel[op.model],
    };
  }
  if (opDimension(op) === 'fast') {
    return {
      providerValue: provider?.fastByModel[op.model],
      lastModel: provider?.lastModel ?? '',
      presetValue: preset?.fastByModel[op.model],
    };
  }
  return {
    providerValue: provider?.effortByModel[op.model],
    lastModel: provider?.lastModel ?? '',
    presetValue: preset?.effortByModel[op.model],
  };
}

function matchesOpConflictBaseline(
  map: Record<string, ProviderMemory>,
  pending: PendingProviderMemoryOp,
): boolean {
  const { op, baseline } = pending;
  const current = captureOpConflictBaseline(map, op);
  if (op.kind === 'set-last-model') return current.lastModel === baseline.lastModel;
  if (current.providerValue !== baseline.providerValue) return false;
  if (current.presetValue !== baseline.presetValue) return false;
  if (baseline.clearedSlots) {
    for (const [key, value] of Object.entries(baseline.clearedSlots)) {
      const slot = map[key];
      const field = op.kind === 'clear-thinking' ? 'thinkingByModel'
        : op.kind === 'clear-effort' ? 'effortByModel' : 'fastByModel';
      if (slot?.[field][op.model] !== value) return false;
    }
  }
  return true;
}

function recordPendingOp(
  key: string,
  op: ProviderMemoryOp,
  base: Record<string, ProviderMemory>,
): void {
  const conflictKey = opConflictKey(op);
  const current = pendingOpsByStorageKey.get(key) ?? [];
  const previous = current.find((entry) => entry.conflictKey === conflictKey);
  const next = [
    ...current.filter((entry) => entry.conflictKey !== conflictKey),
    {
      op,
      conflictKey,
      baseline: previous?.baseline ?? captureOpConflictBaseline(base, op),
    },
  ];
  pendingOpsByStorageKey.set(key, next.slice(-MAX_PENDING_OPS_PER_KEY));
}

function applyPendingOps(
  key: string,
  map: Record<string, ProviderMemory>,
): Record<string, ProviderMemory> {
  let next = map;
  const pendingOps = pendingOpsByStorageKey.get(key) ?? [];
  const survivors: PendingProviderMemoryOp[] = [];
  for (const pending of pendingOps) {
    if (!matchesOpConflictBaseline(next, pending)) continue;
    survivors.push(pending);
    next = applyProviderMemoryOp(next, pending.op);
  }
  if (survivors.length !== pendingOps.length) {
    if (survivors.length > 0) pendingOpsByStorageKey.set(key, survivors);
    else pendingOpsByStorageKey.delete(key);
  }
  return next;
}

function loadFromStorage(): Record<string, ProviderMemory> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey());
    return raw ? readMap(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function load(): Record<string, ProviderMemory> {
  if (cache) return cache;
  const key = storageKey();
  if (typeof window === 'undefined') {
    cache = {};
    return cache;
  }
  try {
    const rawV2 = window.localStorage.getItem(storageKey());
    if (rawV2) {
      cache = applyPendingOps(key, readMap(JSON.parse(rawV2)));
      return cache;
    }
    const rawV1 = activeDataOwnerId ? null : window.localStorage.getItem(LEGACY_STORAGE_KEY_V1);
    cache = applyPendingOps(key, rawV1 ? backfillGlobalPresets(migrateV1(JSON.parse(rawV1))) : {});
  } catch {
    cache = {};
  }
  return cache;
}

function freshMap(): Record<string, ProviderMemory> {
  if (typeof window === 'undefined') return load();
  const key = storageKey();
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(storageKey());
  } catch {
    return load();
  }
  if (raw === null) return load();
  try {
    const stored = readMap(JSON.parse(raw));
    const next = applyPendingOps(key, stored);
    if (pendingOpsByStorageKey.has(key)) {
      try {
        if (!sameMap(stored, next)) window.localStorage.setItem(key, JSON.stringify(next));
        pendingOpsByStorageKey.delete(key);
      } catch {
      }
    }
    if (cache === null || !sameMap(cache, next)) {
      cache = next;
      emit();
    }
    return next;
  } catch {
    return load();
  }
}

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
export function useProviderModelMemoryVersion(enabled = true): number {
  return useSyncExternalStore(enabled ? subscribe : subscribeNowhere, enabled ? getVersion : noVersion, enabled ? getVersion : noVersion);
}
const subscribeNowhere = (): (() => void) => () => undefined;
const noVersion = (): number => 0;
export function subscribeProviderModelMemory(listener: () => void): () => void {
  return subscribe(listener);
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const onStorage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key !== null && event.key !== storageKey()) return;
    const next = applyPendingOps(storageKey(), loadFromStorage());
    if (cache !== null && sameMap(cache, next)) return;
    cache = next;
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

export function hasAnyProviderModelOverride(): boolean {
  return Object.values(load()).some(
    (slot) =>
      Object.keys(slot.effortByModel).length > 0 ||
      Object.keys(slot.fastByModel).length > 0 ||
      Object.keys(slot.thinkingByModel).length > 0,
  );
}

export function hasProviderModelHistory(): boolean {
  return Object.values(load()).some((slot) => slot.lastModel.length > 0);
}

function persist(
  map: Record<string, ProviderMemory>,
  ops: ProviderMemoryOp[],
  base: Record<string, ProviderMemory>,
): void {
  const key = storageKey();
  cache = map;
  emit();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(key, JSON.stringify(map));
      pendingOpsByStorageKey.delete(key);
    } catch {
      for (const op of ops) recordPendingOp(key, op, base);
    }
  }
  const clonedOps = ops.map(op => ({ ...op }));
  recordHostDefaultsImportAction(() => {
    const current = freshMap();
    const replayed = clonedOps.reduce(applyProviderMemoryOp, current);
    if (replayed !== current) persist(replayed, clonedOps, current);
  });
}

export function getProviderModelChoice(
  agent: AgentKind,
  providerId: string,
): ProviderModelChoice | undefined {
  if (!providerId) return undefined;
  const rec = load()[keyOf(agent, providerId)];
  if (!rec || !rec.lastModel) return undefined;
  const effort =
    load()[presetKeyOf(agent)]?.effortByModel[rec.lastModel] ?? rec.effortByModel[rec.lastModel];
  return effort ? { model: rec.lastModel, effort } : undefined;
}

export function getProviderModelEffort(
  agent: AgentKind,
  providerId: string,
  model: string,
): Effort | undefined {
  if (!providerId || !model) return undefined;
  const map = load();
  return (
    map[presetKeyOf(agent)]?.effortByModel[model] ?? map[keyOf(agent, providerId)]?.effortByModel[model]
  );
}

function setModelEffort(
  agent: AgentKind,
  providerId: string,
  model: string,
  effort: Effort,
  updateLastModel: boolean,
): void {
  if (!providerId || providerId === MODEL_PRESET_SLOT_ID || !model || !effort) return;
  const map = freshMap();
  const ops: ProviderMemoryOp[] = [
    { kind: 'set-effort', agent, providerId, model, effort },
    ...(updateLastModel
      ? [{ kind: 'set-last-model', agent, providerId, model } as ProviderMemoryOp]
      : []),
  ];
  const next = ops.reduce(applyProviderMemoryOp, map);
  if (next === map) return;
  persist(next, ops, map);
}

export function setProviderModelEffort(
  agent: AgentKind,
  providerId: string,
  model: string,
  effort: Effort,
): void {
  setModelEffort(agent, providerId, model, effort, false);
}

export function setProviderModelChoice(
  agent: AgentKind,
  providerId: string,
  model: string,
  effort: Effort,
): void {
  setModelEffort(agent, providerId, model, effort, true);
}

export function getProviderModelFast(
  agent: AgentKind,
  providerId: string,
  model: string,
): boolean | 'ultrafast' | undefined {
  if (!providerId || !model) return undefined;
  const map = load();
  return (
    map[presetKeyOf(agent)]?.fastByModel?.[model] ?? map[keyOf(agent, providerId)]?.fastByModel?.[model]
  );
}

export function setProviderModelFast(
  agent: AgentKind,
  providerId: string,
  model: string,
  enabled: boolean | 'ultrafast',
): void {
  if (!providerId || providerId === MODEL_PRESET_SLOT_ID || !model) return;
  const map = freshMap();
  const op: ProviderMemoryOp = { kind: 'set-fast', agent, providerId, model, enabled };
  const next = applyProviderMemoryOp(map, op);
  if (next === map) return;
  persist(next, [op], map);
}

export function getProviderModelThinking(
  agent: AgentKind,
  providerId: string,
  model: string,
): boolean | undefined {
  if (!providerId || !model) return undefined;
  const map = load();
  return (
    map[presetKeyOf(agent)]?.thinkingByModel?.[model] ??
    map[keyOf(agent, providerId)]?.thinkingByModel?.[model]
  );
}

export function setProviderModelThinking(
  agent: AgentKind,
  providerId: string,
  model: string,
  enabled: boolean,
): void {
  if (!providerId || providerId === MODEL_PRESET_SLOT_ID || !model) return;
  const map = freshMap();
  const op: ProviderMemoryOp = { kind: 'set-thinking', agent, providerId, model, enabled };
  const next = applyProviderMemoryOp(map, op);
  if (next === map) return;
  persist(next, [op], map);
}

export function clearProviderModelThinking(agent: AgentKind, providerId: string, model: string): void {
  if (!providerId || providerId === MODEL_PRESET_SLOT_ID || !model) return;
  const map = freshMap();
  const op: ProviderMemoryOp = { kind: 'clear-thinking', agent, providerId, model };
  const next = applyProviderMemoryOp(map, op);
  if (next === map) return;
  persist(next, [op], map);
}

function withModelKey<K extends 'effortByModel' | 'fastByModel' | 'thinkingByModel'>(
  map: Record<string, ProviderMemory>,
  slotKey: string,
  field: K,
  model: string,
  value: string | boolean,
): Record<string, ProviderMemory> {
  const slot = map[slotKey];
  const nextField = { ...(slot?.[field] ?? {}) };
  (nextField as Record<string, string | boolean>)[model] = value;
  return {
    [slotKey]: {
      lastModel: slot?.lastModel ?? '',
      effortByModel: field === 'effortByModel' ? (nextField as Record<string, Effort>) : slot?.effortByModel ?? {},
      fastByModel: field === 'fastByModel' ? (nextField as Record<string, boolean | 'ultrafast'>) : slot?.fastByModel ?? {},
      thinkingByModel:
        field === 'thinkingByModel' ? (nextField as Record<string, boolean>) : slot?.thinkingByModel ?? {},
    },
  };
}

function withoutModelKey(
  slot: ProviderMemory | undefined,
  field: 'effortByModel' | 'fastByModel' | 'thinkingByModel',
  model: string,
): ProviderMemory | null {
  if (!slot || !(model in slot[field])) return null;
  const nextField = { ...slot[field] };
  delete nextField[model];
  return { ...slot, [field]: nextField } as ProviderMemory;
}

export function clearProviderModelEffort(
  agent: AgentKind,
  providerId: string,
  model: string,
): void {
  if (!providerId || providerId === MODEL_PRESET_SLOT_ID || !model) return;
  const map = freshMap();
  const op: ProviderMemoryOp = { kind: 'clear-effort', agent, providerId, model };
  const next = applyProviderMemoryOp(map, op);
  if (next === map) return;
  persist(next, [op], map);
}

export function clearProviderModelFast(agent: AgentKind, providerId: string, model: string): void {
  if (!providerId || providerId === MODEL_PRESET_SLOT_ID || !model) return;
  const map = freshMap();
  const op: ProviderMemoryOp = { kind: 'clear-fast', agent, providerId, model };
  const next = applyProviderMemoryOp(map, op);
  if (next === map) return;
  persist(next, [op], map);
}

export function editProviderModelMemoryBatch(ops: readonly ProviderModelMemoryEdit[]): boolean {
  const clonedOps = ops.map(op => ({ ...op }));
  return runWithHostDefaultsImportRecord(
    () => {
      editProviderModelMemoryBatch(clonedOps);
    },
    () => {
      if (ops.some((op) => !op.providerId || op.providerId === MODEL_PRESET_SLOT_ID || !op.model)) return false;
      const next = ops.reduce(applyProviderMemoryOp, freshMap());
      const key = storageKey();
      try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { return false; }
      pendingOpsByStorageKey.delete(key);
      cache = next;
      emit();
      return true;
    },
    applied => applied,
  );
}

export type ProviderModelMemoryEdit = Extract<ProviderMemoryOp,
  { kind: 'set-effort' | 'set-fast' | 'clear-effort' | 'clear-fast' }>;

type ModelMemorySeed = Record<string, Pick<ProviderMemory, 'effortByModel' | 'fastByModel' | 'thinkingByModel'>>;
export function snapshotForSeed(): ModelMemorySeed;
export function snapshotForSeed(expectedOwner: string | null): ModelMemorySeed | null;
export function snapshotForSeed(expectedOwner?: string | null): ModelMemorySeed | null {
  if (expectedOwner !== undefined && activeDataOwnerId !== expectedOwner) return null;
  const out: ModelMemorySeed = {};
  for (const [k, slot] of Object.entries(load())) {
    out[k] = {
      effortByModel: { ...slot.effortByModel },
      fastByModel: { ...slot.fastByModel },
      thinkingByModel: { ...slot.thinkingByModel },
    };
  }
  return out;
}

export function setProviderModelMemoryOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  if (normalized) migrateLegacyToOwner(normalized);
  activeDataOwnerId = normalized;
  cache = null;
  emit();
}

export function applyHostProviderModelMemory(ownerId: string | null, raw: unknown): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId !== normalized) return;
  if (raw === undefined) return;
  if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) return;
  const current = load();
  const parsed = raw === null ? {} : readMap(raw);
  const next: Record<string, ProviderMemory> = {};
  for (const [key, slot] of Object.entries(parsed)) {
    next[key] = {
      ...slot,
      lastModel: slot.lastModel || current[key]?.lastModel || '',
    };
  }
  if (sameMap(current, next)) return;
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
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(keyBeforeReset);
      window.localStorage.removeItem(STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY_V1);
    } catch {
    }
  }
  activeDataOwnerId = null;
}

export const __STORAGE_KEY = STORAGE_KEY;
export const __LEGACY_STORAGE_KEY_V1 = LEGACY_STORAGE_KEY_V1;

export function getProviderModelMemoryOwner(): string | null { return activeDataOwnerId; }
