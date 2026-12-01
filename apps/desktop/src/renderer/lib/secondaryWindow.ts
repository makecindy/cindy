/**
 * secondaryWindow —— 判断当前 renderer 是否运行在「在新窗口打开」开出来的副窗口里，
 * 并统一提供冷启动 URL 参数与预热 spare 热指派(IPC assign)的当前启动目标。
 *
 * 副窗口由 main/secondary-windows.ts 用启动参数 `?secondaryWindow=1` 打开(查询参数
 * 在 hash 之前,不影响 hash router 路由)。副窗口据此:
 *   - 默认折叠左栏(MainLayout getInitialCollapsed)
 *   - 关闭按钮走"只关本窗"语义、跳过主窗那套退出确认(WindowControls)
 *   - 若携带 `?spare=1`，说明这是后台预热的待命窗，停在 BootGate 等待 main 的 assign IPC。
 */

import { useSyncExternalStore } from 'react';

import type { SecondaryWindowAssignment } from '../../shared/secondaryWindow';

let activeAssignment: SecondaryWindowAssignment | null = null;
let initialRightSidebarClaimArmed: boolean | null = null;
const assignmentSubscribers = new Set<() => void>();

function notifyAssignmentSubscribers(): void {
  for (const subscriber of [...assignmentSubscribers]) subscriber();
}

function readSearchParam(name: string): string | null {
  try {
    const value = new URLSearchParams(window.location.search).get(name);
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function isSecondaryWindow(): boolean {
  return readSearchParam('secondaryWindow') === '1';
}

/** 启动 URL 带有 `?spare=1` 时表示该窗口仍在后台待命。 */
export function isPrewarmedSecondaryWindowQuery(): boolean {
  return isSecondaryWindow() && readSearchParam('spare') === '1';
}

/** 预热 spare 尚未收到 main 的 assign IPC 前为 true(待命期跳过非必要后台订阅)。 */
export function isSecondaryWindowWaitingForAssignment(): boolean {
  return isPrewarmedSecondaryWindowQuery() && activeAssignment === null;
}

export function subscribeSecondaryWindowAssignment(cb: () => void): () => void {
  assignmentSubscribers.add(cb);
  return () => {
    assignmentSubscribers.delete(cb);
  };
}

export function useIsSecondaryWindowWaitingForAssignment(): boolean {
  return useSyncExternalStore(
    subscribeSecondaryWindowAssignment,
    isSecondaryWindowWaitingForAssignment,
  );
}

/** 读取热指派对象(冷启动副窗返回 null)。 */
export function getSecondaryWindowAssignment(): SecondaryWindowAssignment | null {
  return activeAssignment;
}

/** 接收 main 对预热 spare 的任务指派，唤醒离开待命态并武装一次性右侧栏认领权。 */
export function applySecondaryWindowAssignment(assignment: SecondaryWindowAssignment): void {
  // Enter the same reload path as a cold task window. Keep the hash route and
  // React Router history state intact, including reloads before the first navigation.
  const url = new URL(window.location.href);
  url.searchParams.delete('spare');
  url.searchParams.set('bootSession', assignment.sessionId);
  if (assignment.deviceId) url.searchParams.set('bootDevice', assignment.deviceId);
  else url.searchParams.delete('bootDevice');
  if (assignment.messageClientId) url.searchParams.set('bootMessage', assignment.messageClientId);
  else url.searchParams.delete('bootMessage');
  window.history.replaceState(window.history.state, '', url);
  activeAssignment = assignment;
  initialRightSidebarClaimArmed = true;
  notifyAssignmentSubscribers();
}

/**
 * 消费一次「新窗口首次落地时认领目标任务右侧栏」的资格(one-shot)。
 * 副窗后续由用户手动切换到其它任务时返回 false，不会误关老窗口的右侧栏。
 */
export function consumePendingSecondaryWindowRightSidebarClaim(): boolean {
  if (!isSecondaryWindow()) return false;
  if (initialRightSidebarClaimArmed === null) {
    initialRightSidebarClaimArmed =
      !isPrewarmedSecondaryWindowQuery() && readSearchParam('bootSession') !== null;
  }
  if (!initialRightSidebarClaimArmed) return false;
  initialRightSidebarClaimArmed = false;
  return true;
}

/**
 * 副窗口启动时要定位到的 sessionId(热指派优先，否则读启动参数 `?bootSession=<id>`)。
 */
export function getBootSessionId(): string | null {
  if (activeAssignment?.sessionId) return activeAssignment.sessionId;
  return readSearchParam('bootSession');
}

/** Device-link origin carried by a task drag or hot assignment into a secondary window. */
export function getBootDeviceId(): string | null {
  if (activeAssignment) return activeAssignment.deviceId ?? null;
  return readSearchParam('bootDevice');
}

/** Optional message anchor; the boot gate retains it across canonical task routing. */
export function getBootMessageClientId(): string | null {
  if (activeAssignment) return activeAssignment.messageClientId ?? null;
  return readSearchParam('bootMessage');
}

/** 仅测试用:重置模块级热指派与认领状态。 */
export function __resetSecondaryWindowStateForTests(): void {
  activeAssignment = null;
  initialRightSidebarClaimArmed = null;
  assignmentSubscribers.clear();
}
