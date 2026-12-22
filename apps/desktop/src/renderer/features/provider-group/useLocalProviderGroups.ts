import { useEffect, useState } from 'react';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { LocalProviderGroupList, LocalProviderKeyChecks, ProviderGroupConfig } from '../../../shared/providerGroup';

type LocalGroups = Readonly<Record<string, ProviderGroupConfig>>;

export interface LocalProviderGroupsState {
  groups: LocalGroups;
  keyChecks?: LocalProviderKeyChecks[];
  ready: boolean;
  failed: boolean;
  loading: boolean;
}

const EMPTY: LocalGroups = Object.freeze({});

interface GroupsState {
  owner: DataOwnerGeneration | null;
  snapshot: LocalGroups;
  keyChecks?: LocalProviderKeyChecks[];
  ready: boolean;
  failed: boolean;
  loading: boolean;
  loaded: Promise<void> | null;
  revision: number;
}

const state: GroupsState = { owner: null, snapshot: EMPTY, ready: false, failed: false, loading: false, loaded: null, revision: 0 };
let scheduleRead = createCoalescedRefresh<void>();
let offProviders: (() => void) | null = null;
let offChanged: (() => void) | null = null;
const listeners = new Set<() => void>();

function sameOwner(a: DataOwnerGeneration | null, b: DataOwnerGeneration): boolean {
  return a?.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
}

function stateFor(owner: DataOwnerGeneration): GroupsState {
  if (!sameOwner(state.owner, owner)) {
    if (state.owner?.dataOwnerId !== owner.dataOwnerId) {
      state.snapshot = EMPTY;
      state.ready = false;
      state.failed = false;
    }
    state.keyChecks = undefined;
    scheduleRead = createCoalescedRefresh<void>();
    state.owner = owner;
    state.loaded = null;
    state.loading = true;
    state.revision += 1;
  }
  return state;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function reload(owner: DataOwnerGeneration, catalogChanged = false): Promise<void> {
  const api = window.electronAPI?.providerGroup;
  stateFor(owner);
  if (typeof api?.command !== 'function') {
    state.ready = true;
    state.failed = true;
    state.keyChecks = undefined;
    state.loading = false;
    notify();
    return Promise.resolve();
  }
  const revision = ++state.revision;
  const checksOnly = catalogChanged && state.ready && !state.failed && !state.loading;
  if (!checksOnly) state.loading = true;
  const settle = (groups: LocalGroups | null, checks?: LocalProviderKeyChecks[]) => {
    if (revision !== state.revision || !sameOwner(state.owner, owner) || !isDataOwnerGenerationCurrent(owner)) return;
    state.keyChecks = checks;
    if (checksOnly) {
      notify();
      return;
    }
    if (groups) state.snapshot = groups;
    state.ready = true;
    state.failed = groups === null;
    state.loading = false;
    if (groups === null) state.loaded = null;
    notify();
  };
  state.loaded = scheduleRead(async () => {
    try {
      const result = await api.command({ action: 'list', includeKeyChecks: true });
      if (result && Array.isArray(result.keyChecks)) {
        const { groups, keyChecks } = result as LocalProviderGroupList;
        settle(groups, keyChecks);
      } else settle((result ?? EMPTY) as LocalGroups);
    } catch {
      settle(null);
    }
  });
  if (!checksOnly) notify();
  return state.loaded;
}

function subscribe(owner: DataOwnerGeneration, listener: () => void): () => void {
  listeners.add(listener);
  if (!stateFor(owner).loaded) void reload(owner);
  offProviders ??= window.electronAPI?.maker?.onProvidersChanged?.(() => void reload(getDataOwnerGeneration(), true)) ?? null;
  offChanged ??= window.electronAPI?.providerGroup?.onChanged?.(() => void reload(getDataOwnerGeneration())) ?? null;
  return () => {
    listeners.delete(listener);
  };
}

export function peekLocalProviderGroup(providerId: string): { ready: boolean; config: ProviderGroupConfig | null } {
  const source = stateFor(getDataOwnerGeneration());
  return { ready: source.ready, config: source.snapshot[providerId] ?? null };
}

function current(source: GroupsState): LocalProviderGroupsState {
  return { groups: source.snapshot, ...(source.keyChecks ? { keyChecks: source.keyChecks } : {}), ready: source.ready, failed: source.failed, loading: source.loading };
}

export function useLocalProviderGroupsState(): LocalProviderGroupsState {
  const owner = getDataOwnerGeneration();
  const source = stateFor(owner);
  const [view, setView] = useState(() => ({ owner, value: current(source) }));
  useEffect(() => {
    setView({ owner, value: current(source) });
    return subscribe(owner, () => setView({ owner, value: current(state) }));
  }, [owner, source]);
  return view.owner === owner ? view.value : current(source);
}

export function useLocalProviderGroups(): LocalGroups {
  return useLocalProviderGroupsState().groups;
}

export const __testing = {
  reset(): void {
    state.owner = null;
    state.snapshot = EMPTY;
    state.ready = false;
    state.failed = false;
    state.loading = false;
    state.loaded = null;
    state.revision = 0;
    state.keyChecks = undefined;
    offProviders?.();
    offProviders = null;
    offChanged?.();
    offChanged = null;
    listeners.clear();
  },
};
