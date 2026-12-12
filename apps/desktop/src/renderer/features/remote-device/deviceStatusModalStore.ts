import { useSyncExternalStore } from 'react';

export type DeviceStatusModalTab = 'devices' | 'monitor-wall' | 'this-device' | 'topology' | 'activity';

export interface DeviceStatusModalState {
  open: boolean;
  tab: DeviceStatusModalTab;
  focusDeviceId: string | null;
  focusRequestKey: string | null;
  highlightNewIds: readonly string[];
}

const INITIAL_STATE: DeviceStatusModalState = {
  open: false,
  tab: 'devices',
  focusDeviceId: null,
  focusRequestKey: null,
  highlightNewIds: [],
};

let state: DeviceStatusModalState = INITIAL_STATE;
let focusSeq = 0;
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
  const focusDeviceId = options?.focusDeviceId ?? null;
  const focusRequestKey = focusDeviceId ? `${focusDeviceId}:${++focusSeq}` : null;
  emit({
    open: true,
    tab: options?.tab ?? 'devices',
    focusDeviceId,
    focusRequestKey,
    highlightNewIds: options?.highlightNewIds ?? [],
  });
}

export function setDeviceStatusModalTab(tab: DeviceStatusModalTab): void {
  if (state.tab === tab) return;
  emit({ ...state, tab });
}

export function closeDeviceStatusModal(): void {
  if (!state.open) return;
  emit({
    ...INITIAL_STATE,
  });
}

export function useDeviceStatusModalState(): DeviceStatusModalState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  );
}

export function __resetDeviceStatusModalStoreForTests(): void {
  state = INITIAL_STATE;
  focusSeq = 0;
  listeners.clear();
}
