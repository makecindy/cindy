import {
  parseModelFavoriteMutation,
  PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH,
  sameModelFavorite,
  type ModelFavoriteMutation,
} from '@cindy/device-link';

import { useSyncExternalStore } from 'react';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isSelectableVendor } from '@/lib/agentVendors';
import type { Effort } from '@/lib/userPreferences.types';

import {
  isCanonicalModelEffort,
  modelConfigCopyIdentity,
  normalizeModelConfigCopy,
  type ModelConfigCopy,
} from './modelConfigCopy';
import type { ModelEngine } from './modelEnginePrefs';
import { createStorageReconciler } from './storageOpReplay';

let requireDurableWrite = false;
const STORAGE_KEY = 'xdt:modelFavorites:v1';
export const LOCAL_FAVORITE_PROVIDER_ID_MAX_LENGTH = PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH;

export type ModelFavoriteConfig = ModelConfigCopy;

export interface ModelFavoriteItem extends ModelFavoriteConfig {
  uid: string;
}

export interface ModelFavoritePatch {
  agent?: ModelEngine;
  effort?: Effort | null;
  fast?: boolean | 'ultrafast';
}

interface FavoritesState {
  uidSeq: number;
  items: ModelFavoriteItem[];
  seeded?: true;
}

const UID_PREFIX = 'fav-';

let activeDataOwnerId: string | null = null;
let hostSyncedOwnerKey: string | null = null;
let hostConfirmedFavorites: { ownerKey: string; items: readonly ModelFavoriteItem[] } | null = null;
let pendingOptimisticOwnerKey: string | null = null;
const pendingOptimisticUids = new Map<string, string | null>();
let hostFavoriteOpChain: Promise<void> = Promise.resolve();
let hostFavoriteOpSeq = 0;

function clearPendingOptimisticUids(): void {
  pendingOptimisticOwnerKey = null;
  pendingOptimisticUids.clear();
}

function trackPendingOptimisticUid(
  stamp: { dataOwnerId: string | null; ownerGeneration: number },
  optimisticUid: string,
): void {
  const key = ownerStampKey(stamp.dataOwnerId, stamp.ownerGeneration);
  if (!key) return;
  if (pendingOptimisticOwnerKey !== key) {
    pendingOptimisticUids.clear();
    pendingOptimisticOwnerKey = key;
  }
  pendingOptimisticUids.set(optimisticUid, null);
}

export function recordHostConfirmedFavorites(
  ownerId: string | null,
  ownerGeneration: number,
  items: readonly ModelFavoriteItem[],
): void {
  const key = ownerStampKey(ownerId, ownerGeneration);
  if (!key) return;
  hostConfirmedFavorites = { ownerKey: key, items };
}

function resolveConfirmedExpectedItem(
  stamp: { dataOwnerId: string | null; ownerGeneration: number },
  expected: ModelFavoriteItem,
  allowIdentityRemap: boolean,
): ModelFavoriteItem {
  const key = ownerStampKey(stamp.dataOwnerId, stamp.ownerGeneration);
  if (!key || !hostConfirmedFavorites || hostConfirmedFavorites.ownerKey !== key) return expected;
  if (pendingOptimisticOwnerKey === key && pendingOptimisticUids.has(expected.uid)) {
    const confirmedUid = pendingOptimisticUids.get(expected.uid);
    if (!confirmedUid) return expected;
    const mapped = hostConfirmedFavorites.items.find(item => item.uid === confirmedUid);
    if (mapped && modelConfigCopyIdentity(mapped) === modelConfigCopyIdentity(expected)) return mapped;
    return expected;
  }
  if (!allowIdentityRemap) return expected;
  const byUid = hostConfirmedFavorites.items.find(item => item.uid === expected.uid);
  if (byUid && sameModelFavorite(byUid, expected)) return byUid;
  const identity = modelConfigCopyIdentity(expected);
  const byIdentity = hostConfirmedFavorites.items.find(item => modelConfigCopyIdentity(item) === identity);
  return byIdentity ?? expected;
}

function normalizeOwnerId(ownerId: string | null): string | null {
  return typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
}

function ownerStampKey(ownerId: string | null, generation: number): string | null {
  const normalized = normalizeOwnerId(ownerId);
  return normalized ? `${normalized}:${generation}` : null;
}

function captureCurrentOwnerStamp(): { dataOwnerId: string | null; ownerGeneration: number } {
  const gen = getDataOwnerGeneration();
  return { dataOwnerId: activeDataOwnerId, ownerGeneration: gen.generation };
}

function isOwnerStampStillCurrent(stamp: { dataOwnerId: string | null; ownerGeneration: number }): boolean {
  if (activeDataOwnerId !== stamp.dataOwnerId) return false;
  const gen = getDataOwnerGeneration();
  if (gen.dataOwnerId !== null && gen.dataOwnerId !== stamp.dataOwnerId) return false;
  return gen.generation === stamp.ownerGeneration;
}

function hostFavoritesApi() {
  if (typeof window === 'undefined') return null;
  return window.electronAPI?.hostClientMode === true ? window.electronAPI.hostModelFavorites ?? null : null;
}

export function runSerializedHostFavoriteOp<T>(
  work: (seq: number, isLatest: () => boolean) => Promise<T>,
): Promise<T> {
  const seq = ++hostFavoriteOpSeq;
  const run = hostFavoriteOpChain.then(
    () => work(seq, () => seq === hostFavoriteOpSeq),
    () => work(seq, () => seq === hostFavoriteOpSeq),
  );
  hostFavoriteOpChain = run.then(() => undefined, () => undefined);
  return run;
}

function enqueueHostFavoriteMutation(
  stamp: { dataOwnerId: string | null; ownerGeneration: number },
  preMutationLocalItems: readonly ModelFavoriteItem[],
  mutation: ModelFavoriteMutation,
  optimisticUid?: string,
): void {
  if (mutation.kind === 'add' && optimisticUid) {
    trackPendingOptimisticUid(stamp, optimisticUid);
  }
  void runSerializedHostFavoriteOp(async (_seq, isLatest) => {
    const api = hostFavoritesApi();
    if (!api || !isOwnerStampStillCurrent(stamp)) return;
    let didImport = false;
    if (!isModelFavoritesHostSynced(stamp.dataOwnerId, stamp.ownerGeneration)) {
      try {
        const imported = (await api.importFromWindow(preMutationLocalItems)) as ModelFavoriteItem[];
        if (!isOwnerStampStillCurrent(stamp)) return;
        recordHostConfirmedFavorites(stamp.dataOwnerId, stamp.ownerGeneration, imported);
        setModelFavoritesHostSynced(stamp.dataOwnerId, true, stamp.ownerGeneration);
        didImport = true;
      } catch {
        return;
      }
    }
    if (!isOwnerStampStillCurrent(stamp)) return;
    const resolvedMutation: ModelFavoriteMutation = mutation.kind === 'add'
      ? mutation
      : {
          ...mutation,
          expected: resolveConfirmedExpectedItem(stamp, mutation.expected as ModelFavoriteItem, didImport),
        };
    try {
      const items = (await api.apply(resolvedMutation)) as ModelFavoriteItem[];
      if (!isOwnerStampStillCurrent(stamp)) return;
      recordHostConfirmedFavorites(stamp.dataOwnerId, stamp.ownerGeneration, items);
      if (mutation.kind === 'add' && optimisticUid) {
        const key = ownerStampKey(stamp.dataOwnerId, stamp.ownerGeneration);
        if (key && pendingOptimisticOwnerKey === key && pendingOptimisticUids.has(optimisticUid)) {
          const addedIdentity = modelConfigCopyIdentity(mutation.item as ModelFavoriteConfig);
          const confirmed = items.find(item => modelConfigCopyIdentity(item) === addedIdentity);
          if (confirmed) pendingOptimisticUids.set(optimisticUid, confirmed.uid);
        }
      }
      if (!isLatest()) return;
      clearPendingOptimisticUids();
      replaceModelFavoritesFromHost(stamp.dataOwnerId, items);
    } catch {
      if (!isModelFavoritesHostSynced(stamp.dataOwnerId, stamp.ownerGeneration)) return;
      try {
        const refreshed = (await api.get()) as ModelFavoriteItem[];
        if (!isOwnerStampStillCurrent(stamp)) return;
        recordHostConfirmedFavorites(stamp.dataOwnerId, stamp.ownerGeneration, refreshed);
        if (!isLatest()) return;
        clearPendingOptimisticUids();
        replaceModelFavoritesFromHost(stamp.dataOwnerId, refreshed);
      } catch {
      }
    }
  });
}

function storageKey(): string {
  return activeDataOwnerId ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}` : STORAGE_KEY;
}

function emptyState(): FavoritesState {
  return { uidSeq: 1, items: [] };
}

function uidOfSeq(seq: number): string {
  return `${UID_PREFIX}${seq}`;
}

function seqOfUid(uid: string): number | null {
  if (!uid.startsWith(UID_PREFIX)) return null;
  const rest = uid.slice(UID_PREFIX.length);
  if (!/^\d+$/.test(rest)) return null;
  const n = Number(rest);
  return Number.isSafeInteger(n) ? n : null;
}


function sanitize(raw: unknown): FavoritesState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const r = raw as { uidSeq?: unknown; items?: unknown; seeded?: unknown };
  const rawItems = Array.isArray(r.items) ? r.items : [];
  let uidSeq =
    typeof r.uidSeq === 'number' && Number.isSafeInteger(r.uidSeq) && r.uidSeq > 0 ? r.uidSeq : 1;

  const seenUids = new Set<string>();
  const parsed: Array<{ config: ModelFavoriteConfig; uid: string | null }> = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const config = normalizeModelConfigCopy(entry as Record<string, unknown>);
    if (!config) continue;
    const rawUid = (entry as { uid?: unknown }).uid;
    const uid = typeof rawUid === 'string' && rawUid.length > 0 && !seenUids.has(rawUid)
      ? rawUid
      : null;
    if (uid) {
      seenUids.add(uid);
      const seq = seqOfUid(uid);
      if (seq !== null && seq >= uidSeq) uidSeq = seq + 1;
    }
    parsed.push({ config, uid });
  }

  const items: ModelFavoriteItem[] = parsed.map(({ config, uid }) => {
    if (uid) return { uid, ...config };
    let next = uidOfSeq(uidSeq);
    while (seenUids.has(next)) {
      uidSeq += 1;
      next = uidOfSeq(uidSeq);
    }
    uidSeq += 1;
    seenUids.add(next);
    return { uid: next, ...config };
  });

  return { uidSeq, items, ...(r.seeded === true ? { seeded: true as const } : {}) };
}

let cache: FavoritesState | null = null;

function loadFromKey(key: string): FavoritesState {
  if (typeof window === 'undefined') return emptyState();
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? sanitize(JSON.parse(raw)) : emptyState();
  } catch {
    return emptyState();
  }
}

function loadFromStorage(): FavoritesState {
  return loadFromKey(storageKey());
}

function load(): FavoritesState {
  if (!cache) cache = loadFromStorage();
  return cache;
}

function freshState(): FavoritesState {
  if (typeof window === 'undefined') return load();
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storageKey());
  } catch {
    return load();
  }
  if (raw === null) return load();
  try {
    return sanitize(JSON.parse(raw));
  } catch {
    return load();
  }
}

function sameState(a: FavoritesState, b: FavoritesState): boolean {
  return (
    a.uidSeq === b.uidSeq
    && a.seeded === b.seeded
    && a.items.length === b.items.length
    && a.items.every((item, i) => {
      const other = b.items[i];
      return (
        other !== undefined && item.uid === other.uid && modelConfigCopyIdentity(item) === modelConfigCopyIdentity(other)
      );
    })
  );
}

type FavoritesOp =
  | { kind: 'add'; config: ModelFavoriteConfig; preferredUid: string }
  | { kind: 'seed'; config: ModelFavoriteConfig; preferredUid: string }
  | { kind: 'update'; uid: string; patch: ModelFavoritePatch }
  | { kind: 'remove'; uid: string };

function appendFavorite(
  state: FavoritesState,
  config: ModelFavoriteConfig,
  preferredUid: string,
): FavoritesState {
  const identity = modelConfigCopyIdentity(config);
  if (state.items.some((item) => modelConfigCopyIdentity(item) === identity)) return state;
  const taken = new Set(state.items.map((item) => item.uid));
  let uid = preferredUid;
  if (!uid || taken.has(uid)) {
    let seq = state.uidSeq;
    uid = uidOfSeq(seq);
    while (taken.has(uid)) {
      seq += 1;
      uid = uidOfSeq(seq);
    }
  }
  const seq = seqOfUid(uid);
  return {
    ...state,
    uidSeq: seq !== null ? Math.max(state.uidSeq, seq + 1) : state.uidSeq,
    items: [...state.items, { uid, ...config }],
  };
}

function configOf(item: ModelFavoriteItem): ModelFavoriteConfig {
  return {
    providerId: item.providerId,
    modelId: item.modelId,
    agent: item.agent,
    ...(item.effort ? { effort: item.effort } : {}),
    ...(item.fast ? { fast: item.fast } : {}),
  };
}

function patchConfig(
  config: ModelFavoriteConfig,
  patch: ModelFavoritePatch,
): ModelFavoriteConfig | null {
  const next: ModelFavoriteConfig = { ...config };
  if (patch.agent !== undefined) {
    if (!isSelectableVendor(patch.agent)) return null;
    next.agent = patch.agent;
  }
  if ('effort' in patch) {
    if (isCanonicalModelEffort(patch.effort)) next.effort = patch.effort;
    else delete next.effort;
  }
  if (patch.fast !== undefined) {
    if (patch.fast === true || patch.fast === 'ultrafast') next.fast = patch.fast;
    else delete next.fast;
  }
  return next;
}

function applyOp(state: FavoritesState, op: FavoritesOp): FavoritesState {
  switch (op.kind) {
    case 'add':
      return appendFavorite(state, op.config, op.preferredUid);
    case 'seed': {
      if (state.seeded) return state;
      if (state.items.length > 0) return { ...state, seeded: true };
      const added = appendFavorite(state, op.config, op.preferredUid);
      return { ...added, seeded: true };
    }
    case 'update': {
      const index = state.items.findIndex((item) => item.uid === op.uid);
      if (index < 0) return state;
      const current = state.items[index] as ModelFavoriteItem;
      const patched = patchConfig(configOf(current), op.patch);
      if (!patched) return state;
      const next: ModelFavoriteItem = { uid: current.uid, ...patched };
      if (modelConfigCopyIdentity(next) === modelConfigCopyIdentity(current)) return state;
      const items = [...state.items];
      items[index] = next;
      return { ...state, items };
    }
    case 'remove': {
      const items = state.items.filter((item) => item.uid !== op.uid);
      if (items.length === state.items.length) return state;
      return { ...state, items };
    }
  }
}

function uidTargetOf(op: FavoritesOp): string {
  return op.kind === 'add' || op.kind === 'seed' ? op.preferredUid : op.uid;
}

function compactFavoriteOps(log: readonly FavoritesOp[], op: FavoritesOp): readonly FavoritesOp[] {
  if (op.kind === 'remove') {
    return [...log.filter((entry) => uidTargetOf(entry) !== op.uid), op];
  }
  if (op.kind === 'update') {
    const index = log.findIndex((entry) => uidTargetOf(entry) === op.uid);
    const target = index >= 0 ? log[index] : undefined;
    if (target && (target.kind === 'add' || target.kind === 'seed')) {
      const merged = patchConfig(target.config, op.patch);
      if (!merged) return log;
      const next = [...log];
      next[index] = { ...target, config: merged };
      return next;
    }
    if (target && target.kind === 'update') {
      const next = [...log];
      next[index] = { kind: 'update', uid: op.uid, patch: { ...target.patch, ...op.patch } };
      return next;
    }
    return [...log, op];
  }
  return [...log, op];
}

const reconciler = createStorageReconciler<FavoritesState, FavoritesOp>({
  read: (key) => (key === storageKey() ? freshState() : loadFromKey(key)),
  apply: applyOp,
  persist: (key, state) => persistTo(key, state),
  adopt: (key, state) => {
    if (key !== storageKey()) return;
    if (sameState(cache ?? emptyState(), state)) return;
    cache = state;
    emit();
  },
  compact: compactFavoriteOps,
  tombstone: (op) => op.kind === 'remove',
});

function commitOp(op: FavoritesOp, knownBase?: FavoritesState): void {
  const base = knownBase ?? freshState();
  const next = applyOp(base, op);
  if (next !== base) persist(next);
  const key = storageKey();
  reconciler.record(key, op);
  reconciler.schedule(key);
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function persistTo(key: string, next: FavoritesState): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch (error) {
      if (requireDurableWrite) throw error;
    }
  }
  if (key !== storageKey()) return;
  cache = next;
  emit();
}

function persist(next: FavoritesState): void {
  persistTo(storageKey(), next);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getItemsSnapshot(): readonly ModelFavoriteItem[] {
  return load().items;
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const refreshActive = (): void => {
    const next = loadFromStorage();
    const prev = cache ?? emptyState();
    if (sameState(prev, next)) return;
    cache = next;
    emit();
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key === null) {
      refreshActive();
      for (const key of reconciler.loggedKeys()) reconciler.schedule(key);
      return;
    }
    if (event.key === storageKey()) {
      refreshActive();
      reconciler.schedule(event.key);
      return;
    }
    if (reconciler.hasOps(event.key)) reconciler.schedule(event.key);
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

export function listModelFavorites(): readonly ModelFavoriteItem[] {
  return getItemsSnapshot();
}

export function getModelFavorite(uid: string): ModelFavoriteItem | undefined {
  if (!uid) return undefined;
  return load().items.find((item) => item.uid === uid);
}

export function addModelFavorite(config: ModelFavoriteConfig): string {
  const normalized = normalizeModelConfigCopy(config);
  if (!normalized) return '';
  const state = freshState();
  const identity = modelConfigCopyIdentity(normalized);
  const existing = state.items.find((item) => modelConfigCopyIdentity(item) === identity);
  if (existing) return existing.uid;
  const uid = uidOfSeq(state.uidSeq);
  if (hostFavoritesApi()) {
    const stamp = captureCurrentOwnerStamp();
    const preItems = state.items;
    const next = appendFavorite(state, normalized, uid);
    if (next !== state) persist({ ...next, seeded: true });
    enqueueHostFavoriteMutation(stamp, preItems, { kind: 'add', item: normalized }, uid);
    return uid;
  }
  commitOp({ kind: 'add', config: normalized, preferredUid: uid }, state);
  return uid;
}

export function seedDefaultFavorite(config: ModelFavoriteConfig): void {
  if (hostFavoritesApi() && !isModelFavoritesHostSynced()) return;
  const state = freshState();
  if (state.seeded) return;
  const normalized = normalizeModelConfigCopy(config);
  if (!normalized) return;
  if (hostFavoritesApi()) {
    const stamp = captureCurrentOwnerStamp();
    const preItems = state.items;
    const uid = uidOfSeq(state.uidSeq);
    const next = applyOp(state, { kind: 'seed', config: normalized, preferredUid: uid });
    if (next !== state) persist(next);
    if (state.items.length === 0) {
      enqueueHostFavoriteMutation(stamp, preItems, { kind: 'add', item: normalized }, uid);
    }
    return;
  }
  commitOp({ kind: 'seed', config: normalized, preferredUid: uidOfSeq(state.uidSeq) }, state);
}

export function updateModelFavorite(uid: string, patch: ModelFavoritePatch): void {
  if (!uid) return;
  if (hostFavoritesApi()) {
    const stamp = captureCurrentOwnerStamp();
    const state = freshState();
    const current = state.items.find((item) => item.uid === uid);
    if (!current) return;
    const patched = patchConfig(configOf(current), patch);
    if (!patched) return;
    const next = applyOp(state, { kind: 'update', uid, patch });
    if (next !== state) persist({ ...next, seeded: true });
    enqueueHostFavoriteMutation(stamp, state.items, { kind: 'update', expected: current, item: patched });
    return;
  }
  commitOp({ kind: 'update', uid, patch });
}

export function removeModelFavorite(uid: string): void {
  if (!uid) return;
  if (hostFavoritesApi()) {
    const stamp = captureCurrentOwnerStamp();
    const state = freshState();
    const current = state.items.find((item) => item.uid === uid);
    if (!current) return;
    const next = applyOp(state, { kind: 'remove', uid });
    if (next !== state) persist({ ...next, seeded: true });
    enqueueHostFavoriteMutation(stamp, state.items, { kind: 'remove', expected: current });
    return;
  }
  commitOp({ kind: 'remove', uid });
}

export function replaceModelFavoritesFromHost(
  ownerId: string | null,
  rawItems: readonly ModelFavoriteItem[],
): void {
  const normalized = normalizeOwnerId(ownerId);
  if (activeDataOwnerId !== normalized) return;
  const next = sanitize({ uidSeq: 1, items: rawItems, seeded: true });
  const prev = cache ?? loadFromStorage();
  if (sameState(prev, next)) {
    cache = next;
    return;
  }
  persist(next);
}

export function setModelFavoritesHostSynced(ownerId: string | null, synced: boolean, ownerGeneration?: number): void {
  const normalized = normalizeOwnerId(ownerId);
  if (synced && activeDataOwnerId !== normalized) return;
  const gen = ownerGeneration ?? getDataOwnerGeneration().generation;
  hostSyncedOwnerKey = synced ? ownerStampKey(normalized, gen) : null;
}

export function isModelFavoritesHostSynced(ownerId?: string | null, ownerGeneration?: number): boolean {
  const target = ownerId === undefined ? activeDataOwnerId : normalizeOwnerId(ownerId);
  const gen = ownerGeneration ?? getDataOwnerGeneration().generation;
  const key = ownerStampKey(target, gen);
  return key !== null && hostSyncedOwnerKey === key;
}

export function subscribeModelFavorites(listener: () => void): () => void {
  return subscribe(listener);
}

export function useModelFavorites(): readonly ModelFavoriteItem[] {
  return useSyncExternalStore(subscribe, getItemsSnapshot, getItemsSnapshot);
}

export function setModelFavoritesOwner(ownerId: string | null): void {
  const normalized = normalizeOwnerId(ownerId);
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  hostSyncedOwnerKey = null;
  hostConfirmedFavorites = null;
  clearPendingOptimisticUids();
  hostFavoriteOpSeq += 1;
  cache = null;
  emit();
}

export function __resetForTest(): void {
  const keyBeforeReset = storageKey();
  cache = null;
  hostSyncedOwnerKey = null;
  hostConfirmedFavorites = null;
  clearPendingOptimisticUids();
  hostFavoriteOpChain = Promise.resolve();
  hostFavoriteOpSeq = 0;
  listeners.clear();
  reconciler.__resetForTest();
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

export function readDurableModelFavorites(expectedOwner?: string | null): readonly ModelFavoriteItem[] | null {
  if (typeof window === 'undefined') return null;
  if (expectedOwner !== undefined && activeDataOwnerId !== normalizeOwnerId(expectedOwner)) return null;
  try {
    const raw = window.localStorage.getItem(storageKey());
    return raw === null ? [] : sanitize(JSON.parse(raw)).items;
  } catch {
    return null;
  }
}

export function accessHostModelFavorites(ownerId: string | null, mutation?: ModelFavoriteMutation): readonly ModelFavoriteItem[] {
  if (activeDataOwnerId !== ownerId) throw new Error('Favorites owner not ready');
  const readDurable = () => {
    const raw = window.localStorage.getItem(storageKey());
    return raw === null ? emptyState() : sanitize(JSON.parse(raw));
  };
  const base = readDurable();
  if (!mutation) return base.items;
  const op = parseModelFavoriteMutation(mutation, LOCAL_FAVORITE_PROVIDER_ID_MAX_LENGTH);
  if (op.kind !== 'add') {
    const current = base.items.find(item => item.uid === op.expected.uid);
    if (!current || !sameModelFavorite(current, op.expected)) throw new Error('Favorite changed; refresh before retrying');
  }
  requireDurableWrite = true;
  try {
    if (op.kind === 'add') {
      const config = normalizeModelConfigCopy(op.item);
      if (!config) throw new Error('Invalid favorite');
      if (base.items.length >= 4096 && !base.items.some(item => modelConfigCopyIdentity(item) === modelConfigCopyIdentity(config))) throw new Error('Favorites limit reached');
      commitOp({kind:'add',config,preferredUid:uidOfSeq(base.uidSeq)},base);
    } else if (op.kind === 'remove') commitOp({kind:'remove',uid:op.expected.uid},base);
    else commitOp({kind:'update',uid:op.expected.uid,patch:{agent:op.item.agent, effort:(op.item.effort as Effort | undefined) ?? null, fast:op.item.fast ?? false}},base);
    return readDurable().items;
  } finally { requireDurableWrite = false; }
}
