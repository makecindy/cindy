import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react';
import type { ModelGroupSelection, ModelGroupSessionBindingView } from '../../shared/modelGroups';
import { getDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

type ToolFailure = {
  model: string;
  route?: { selection: ModelGroupSelection; model: string };
};

const failures = new WeakMap<DataOwnerGeneration, Map<string, ToolFailure>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function remember(entries: Map<string, ToolFailure>, id: string, failure: ToolFailure) {
  const oldest = entries.size >= 128 ? entries.keys().next().value : undefined;
  if (oldest !== undefined) entries.delete(oldest);
  entries.set(id, failure);
}

export function rememberFailedToolModel(owner: DataOwnerGeneration, id: string, model: string) {
  const entries = failures.get(owner) ?? new Map<string, ToolFailure>();
  const existing = entries.get(id);
  if (existing) return existing.model;
  remember(entries, id, { model });
  failures.set(owner, entries);
  return model;
}

export function usePendingToolRoute(
  id: string | undefined,
  binding: ModelGroupSessionBindingView | null,
  liveId?: string,
) {
  const owner = getDataOwnerGeneration();
  useLayoutEffect(() => {
    if (!id || !liveId || id === liveId) return;
    const entries = failures.get(owner);
    const live = entries?.get(liveId);
    if (!entries || !live || entries.has(id)) return;
    entries.delete(liveId);
    entries.set(liveId, live);
    remember(entries, id, live);
    if (live.route) for (const listener of listeners) listener();
  }, [owner, id, liveId]);
  const route = useSyncExternalStore(
    subscribe,
    () => id ? failures.get(owner)?.get(id)?.route : undefined,
    () => undefined,
  );
  const recordRoute = useCallback((selection: ModelGroupSelection, model: string) => {
    const failure = id && failures.get(owner)?.get(id);
    if (!failure) return;
    failure.route = { selection, model };
    for (const listener of listeners) listener();
  }, [id, owner]);
  const pending = binding?.pendingSwitch && route
    && binding.selection.id === route.selection.id && binding.selection.deviceId === route.selection.deviceId
    ? route : null;
  return [pending, recordRoute] as const;
}
