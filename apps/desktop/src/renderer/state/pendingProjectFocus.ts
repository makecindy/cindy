/**
 * pendingProjectFocus —— "请求聚焦某个 project" 的一次性信号
 *
 * 场景：cindy://project/<workingDir>(历史 xdt-maker:// 同)深度链接到达时，MainLayout 调
 * `requestProjectFocus(workingDir)`；CCAgentSidebarUpper 通过
 * useSyncExternalStore 订阅到信号后展开该 project + 滚到 viewport，处理完
 * 调 `consumePendingProjectFocus()` 把 flag 清零。
 *
 * 设计成一次性 token 是因为：
 *   - 同一个 workingDir 可能被多次点（用户连点链接）—— 每次都要触发一次效果，
 *     不能简单存 string 然后比 prev/next 是否变了
 *   - sidebar 可能还没 mount（用户点链接时正在 /settings）—— 把信号留着，
 *     等 sidebar mount 起来再消费
 */

import { useSyncExternalStore } from 'react';

interface PendingFocus {
  /** 项目工作目录或项目键（`local:` / `device:` / `remote:` 前缀均可） */
  workingDir: string;
  /** 单调递增 nonce —— 同一 workingDir 连续两次请求需要触发两次 effect */
  nonce: number;
  /**
   * 同时打开的任务。传入时只负责展开它所在的项目：任务行变成当前任务后会自己滚进视野，
   * 侧边栏不再滚到项目标题，也不提示「找不到项目」，不改动机器筛选。
   */
  sessionId?: string;
}

export interface ProjectFocusOptions {
  sessionId?: string;
}

let pending: PendingFocus | null = null;
let nextNonce = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function requestProjectFocus(workingDir: string, options?: ProjectFocusOptions): void {
  if (!workingDir) return;
  pending = options?.sessionId
    ? { workingDir, nonce: nextNonce++, sessionId: options.sessionId }
    : { workingDir, nonce: nextNonce++ };
  emit();
}

export function consumePendingProjectFocus(): void {
  if (!pending) return;
  pending = null;
  emit();
}

export function getPendingProjectFocus(): PendingFocus | null {
  return pending;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Hook —— sidebar 用它订阅。返回 null 表示当前无待处理 focus 请求。 */
export function usePendingProjectFocus(): PendingFocus | null {
  return useSyncExternalStore(subscribe, getPendingProjectFocus, getPendingProjectFocus);
}

/*
 * 定位到项目后，项目标题行用自己的悬停底色亮一下再淡出，让人一眼看到落点。
 * 与聊天消息跳转定位同款节奏（MessageStream 亮 1200ms）；只换成侧边栏行的悬停色，
 * 不加描边。打开任务时不亮：当前任务行本身就是落点。
 */
const LOCATE_HIGHLIGHT_MS = 1200;
let locatedProjectKey: string | null = null;
let locateTimer: ReturnType<typeof setTimeout> | null = null;
const locateListeners = new Set<() => void>();

function emitLocated(): void {
  for (const l of locateListeners) l();
}

/** 侧边栏把项目滚进视野后调用；再次定位会重新计时。 */
export function markProjectLocated(projectKey: string): void {
  if (locateTimer !== null) clearTimeout(locateTimer);
  locatedProjectKey = projectKey;
  emitLocated();
  locateTimer = setTimeout(() => {
    locateTimer = null;
    locatedProjectKey = null;
    emitLocated();
  }, LOCATE_HIGHLIGHT_MS);
}

function subscribeLocated(cb: () => void): () => void {
  locateListeners.add(cb);
  return () => locateListeners.delete(cb);
}

/** 项目标题行用它判断是否正处在定位高亮中；只有目标行会因此重渲染。 */
export function useProjectLocated(projectKey: string): boolean {
  const getSnapshot = () => locatedProjectKey === projectKey;
  return useSyncExternalStore(subscribeLocated, getSnapshot, getSnapshot);
}
