/**
 * deviceStatusModalStore —— 全局「状态与设备管理」弹窗的轻量外部状态源。
 * ---------------------------------------------------------------------------
 * 供左下角紧凑设备胶囊、头像下拉菜单、侧栏折叠时的顶栏胶囊、以及「新设备一次性提醒」共同唤起
 * 挂载在 MainLayout 的唯一 DeviceStatusModal 实例。
 */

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
