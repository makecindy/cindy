import { useEffect, useSyncExternalStore } from 'react';

import type { ProviderKeySyncAction } from '../../shared/providerKeySyncView';
import type {
  ProviderUseSetCellInput,
  ProviderUseSetCellResult,
  ProviderUseView,
  ProviderUseViewEntry,
} from '../../shared/providerUseView';
import { evictDeviceProviders } from '@/hooks/useDeviceProviders';

let current: ProviderUseView | null = null;
let loading = false;
let again = false;
let tableShape = '';
let offChanged: (() => void) | null = null;
const listeners = new Set<() => void>();

function api() {
  return (window as Partial<Window>).electronAPI?.maker;
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function adopt(view: ProviderUseView): void {
  const shape = view.enabled && view.ready
    ? JSON.stringify(view.entries.map((entry) => [entry.key, entry.cells]))
    : '';
  if (tableShape && shape !== tableShape) {
    for (const device of view.devices) {
      if (!device.self) evictDeviceProviders(device.deviceId, { retainDisplaySnapshot: true });
    }
  }
  tableShape = shape;
  current = view;
  emit();
}

function load(): void {
  const maker = api();
  if (!maker?.getProviderUseView) return;
  if (loading) {
    again = true;
    return;
  }
  loading = true;
  void maker.getProviderUseView().then((view) => { if (view) adopt(view); }, () => undefined).finally(() => {
    loading = false;
    if (again) {
      again = false;
      load();
    }
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!offChanged) {
    const maker = api();
    offChanged = maker?.onProviderUseChanged?.(() => load()) ?? null;
    load();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      offChanged?.();
      offChanged = null;
    }
  };
}

function snapshot(): ProviderUseView | null {
  return current;
}

function subscribeNothing(): () => void {
  return () => undefined;
}

function nothing(): null {
  return null;
}

export function useProviderUseView(enabled = true): ProviderUseView | null {
  const view = useSyncExternalStore(enabled ? subscribe : subscribeNothing, enabled ? snapshot : nothing);
  useEffect(() => {
    if (enabled) load();
  }, [enabled]);
  return view;
}

export function providerUseActive(view: ProviderUseView | null): view is ProviderUseView {
  return Boolean(view?.enabled && view.ready && view.selfDeviceId);
}

export function useProviderUseEntry(providerId: string | null | undefined): {
  view: ProviderUseView | null;
  entry: ProviderUseViewEntry | null;
} {
  const view = useProviderUseView(Boolean(providerId));
  if (!providerId || !providerUseActive(view)) return { view: providerUseActive(view) ? view : null, entry: null };
  return { view, entry: view.entries.find((item) => item.localProviderId === providerId) ?? null };
}

export async function setProviderUseCell(input: ProviderUseSetCellInput): Promise<ProviderUseSetCellResult> {
  const maker = api();
  if (!maker?.setProviderUseCell) return { status: 'refused', reason: 'unavailable' };
  const result = await maker.setProviderUseCell(input);
  load();
  return result;
}

export async function actOnProviderKeySync(action: ProviderKeySyncAction): Promise<void> {
  const maker = api();
  if (!maker?.actOnProviderKeySync) throw new Error('provider key sync is not available');
  adopt(await maker.actOnProviderKeySync(action));
}

export async function setProviderSyncEnabled(enabled: boolean): Promise<void> {
  const maker = api();
  if (!maker?.setProviderSyncEnabled) throw new Error('provider sync is not available');
  adopt(await maker.setProviderSyncEnabled(enabled));
}
