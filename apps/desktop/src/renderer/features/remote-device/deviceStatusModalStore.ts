import { useSyncExternalStore } from 'react';

export type DeviceStatusModalTab = 'devices' | 'this-device' | 'network' | 'updates';

export interface DeviceStatusModalState {
  open: boolean;
  tab: DeviceStatusModalTab;
  deviceId: string | null;
  pane: 'list' | 'detail';
  highlightNewIds: readonly string[];
}

const INITIAL_STATE: DeviceStatusModalState = {
  open: false,
  tab: 'devices',
  deviceId: null,
  pane: 'list',
  highlightNewIds: [],
};

let state: DeviceStatusModalState = INITIAL_STATE;
const listeners = new Set<() => void>();

function emit(next: DeviceStatusModalState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function openDeviceStatusModal(options?: {
  tab?: DeviceStatusModalTab;
  focusDeviceId?: string | null;
  highlightNewIds?: readonly string[];
}): void {
  const tab = options?.tab ?? 'devices';
  const deviceId = tab === 'devices' ? options?.focusDeviceId ?? null : null;
  emit({
    open: true,
    tab,
    deviceId,
    pane: tab === 'devices' && deviceId === null ? 'list' : 'detail',
    highlightNewIds: options?.highlightNewIds ?? [],
  });
}

export function selectDeviceStatusPage(tab: DeviceStatusModalTab, deviceId: string | null = null): void {
  emit({ ...state, tab, deviceId: tab === 'devices' ? deviceId : null, pane: 'detail' });
}

export function settleDeviceStatusDefault(deviceId: string | null): void {
  if (!state.open || state.tab !== 'devices' || state.deviceId !== null) return;
  emit({ ...state, tab: deviceId === null ? 'this-device' : 'devices', deviceId });
}

export function showDeviceStatusList(): void {
  if (state.pane === 'list') return;
  emit({ ...state, pane: 'list' });
}

export function closeDeviceStatusModal(): void {
  if (!state.open) return;
  emit(INITIAL_STATE);
}

export const isDeviceStatusModalOpen = (): boolean => state.open;

export function subscribeDeviceStatusModal(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDeviceStatusModalState(): DeviceStatusModalState {
  return useSyncExternalStore(
    subscribeDeviceStatusModal,
    () => state,
    () => state,
  );
}

export function __resetDeviceStatusModalStoreForTests(): void {
  state = INITIAL_STATE;
  listeners.clear();
}
