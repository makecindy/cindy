/**
 * 这台电脑的「默认上下文上限」（伙伴设置 → 智能路由 → 上下文上限）。
 *
 * 与「默认模型」一行同一口径：它管所有**没单独设置过**的伙伴，新建的与从别的电脑接过来的
 * 伙伴也继承；某个伙伴资料里存了自己的 `capabilities.contextWindowBudget` 时以伙伴自己的为准。
 * 真源在 main（`bot-context-window-default-store.ts`）：会话启动期要用它，而启动可能发生在没有
 * renderer 窗口的路径上（IM / 定时任务），所以不在 localStorage 里另存一份。
 *
 * 这里只是设置页的显示缓存：打开设置页时读一次，写入后用回执刷新；读失败按「跟随模型默认」
 * 显示，下一次打开再读。
 */
import { useEffect, useSyncExternalStore } from 'react';

import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget';

const listeners = new Set<() => void>();
let current: number | null = null;
let loaded = false;
let loading: Promise<void> | null = null;

function botsApi() {
  return window.electronAPI?.localDb?.bots ?? null;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeBuddyContextWindowDefault(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getBuddyContextWindowDefault(): number | null {
  return current;
}

export function loadBuddyContextWindowDefault(): Promise<void> {
  if (loaded) return Promise.resolve();
  const api = botsApi();
  if (!api || typeof api.getContextWindowDefault !== 'function') return Promise.resolve();
  loading ??= api
    .getContextWindowDefault()
    .then((state) => {
      current = normalizeContextWindowBudget(state?.contextWindowBudget);
      loaded = true;
    })
    .catch(() => {
      // 读不到就按未设置显示；写入仍可继续，下一次打开设置页再读。
    })
    .finally(() => {
      loading = null;
      emit();
    });
  return loading;
}

/** 写入并采用主进程回执（而不是乐观地相信自己传进去的数字）。 */
export async function setBuddyContextWindowDefault(next: number | null): Promise<void> {
  const api = botsApi();
  if (!api || typeof api.setContextWindowDefault !== 'function') {
    throw new Error('Buddy context window default is not ready');
  }
  const state = await api.setContextWindowDefault({ contextWindowBudget: next });
  current = normalizeContextWindowBudget(state?.contextWindowBudget);
  loaded = true;
  emit();
}

export function useBuddyContextWindowDefault(): number | null {
  const value = useSyncExternalStore(
    subscribeBuddyContextWindowDefault,
    getBuddyContextWindowDefault,
    getBuddyContextWindowDefault,
  );
  useEffect(() => {
    void loadBuddyContextWindowDefault();
  }, []);
  return value;
}
