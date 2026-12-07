/**
 * 连着多台设备时，主任务列表的展示方式（按账号存在这台电脑上）。
 *
 *  - `list`（默认）：一个垂直列表，与加入这个开关之前完全一样；
 *  - `devices`：段头下多一排设备标签，点哪台看哪台。
 *
 * 只连着本机一台设备时开关和标签都不出现，但不改写已存的选择——再连上别的
 * 设备时沿用上次的展示方式。
 */
import { useSyncExternalStore } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import {
  readSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';

export type SidebarDeviceView = 'list' | 'devices';

const KEY = 'sidebar.deviceView.v1';

export function readSidebarDeviceView(ownerId: string | null): SidebarDeviceView {
  return readSidebarOwnerStorage(KEY, ownerId) === 'devices' ? 'devices' : 'list';
}

// 段头、标签条和侧栏的状态灯聚合读同一个值；读一次存储后在内存里共享。
let cached: { ownerId: string | null; view: SidebarDeviceView } | null = null;
const subscribers = new Set<() => void>();

function emit(): void {
  subscribers.forEach((notify) => notify());
}

function onStorage(event: StorageEvent): void {
  const ownerId = cached?.ownerId;
  if (!ownerId) return;
  if (event.key !== null && event.key !== sidebarOwnerStorageKey(KEY, ownerId)) return;
  // 另一个窗口改了展示方式：丢掉内存值，下次读取回到存储。
  cached = null;
  emit();
}

function subscribe(notify: () => void): () => void {
  if (subscribers.size === 0) window.addEventListener('storage', onStorage);
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0) window.removeEventListener('storage', onStorage);
  };
}

function snapshot(ownerId: string | null): SidebarDeviceView {
  if (!cached || cached.ownerId !== ownerId) {
    cached = { ownerId, view: readSidebarDeviceView(ownerId) };
  }
  return cached.view;
}

/** 用户切换展示方式：立即生效并落盘。存储暂不可写时本次打开期间仍按所选方式展示。 */
export function setSidebarDeviceView(ownerId: string | null, view: SidebarDeviceView): void {
  if (cached?.ownerId === ownerId && cached.view === view) return;
  cached = { ownerId, view };
  writeSidebarOwnerStorage(KEY, ownerId, view);
  emit();
}

export function useSidebarDeviceView(): SidebarDeviceView {
  const { dataOwnerId } = useAuth();
  return useSyncExternalStore(subscribe, () => snapshot(dataOwnerId));
}

/** 仅供测试：清掉模块内存，让下一次读取回到存储。 */
export function resetSidebarDeviceViewForTest(): void {
  cached = null;
}
