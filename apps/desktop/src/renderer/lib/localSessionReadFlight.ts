/**
 * Renderer 侧本机 `local-db:sessions:get` 共享 in-flight 单飞。
 *
 * 切任务时 sessionService.get、WorktreeContext、useTurnElapsed 等多个组件会在同一帧
 * 读取同一会话的元数据。此处只合并正在进行中的 Promise（查完即删、无 TTL），
 * 并按当前账号代次（dataOwnerGeneration）隔离，保留原始返回值与 IPC 错误形态。
 *
 * 写后一致性（engineering-conventions §8.1）：
 * - 惰性订阅 `localDb.sessionsPush.onPatched`（覆盖所有窗口及主进程主动写入，如回合起止、
 *   agent 切换、`/clear`、自动起名、tag 变更、远端 patch-meta），校验 `isDataOwnerPushCurrent`
 *   后立即作废对应 sessionId 的在途登记；
 * - 本地直调写入口在写前/写后调用 `invalidateLocalSessionReadFlight`，确保写后读绝不并入
 *   写前已发出的请求。
 */

import type { Session } from '@/lib/ccAgent.types';
import {
  getDataOwnerGeneration,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const inflight = new Map<string, Promise<Session>>();

let boundSessionsPush: unknown = null;
let unsubscribePatched: (() => void) | null = null;
let ownerSubscriptionBound = false;

function ensureInvalidationListeners(): void {
  if (!ownerSubscriptionBound) {
    ownerSubscriptionBound = true;
    subscribeDataOwnerGeneration(() => {
      inflight.clear();
    });
  }
  const sessionsPush =
    typeof window !== 'undefined' ? window.electronAPI?.localDb?.sessionsPush : undefined;
  if (!sessionsPush || typeof sessionsPush.onPatched !== 'function') return;
  if (boundSessionsPush === sessionsPush) return;
  unsubscribePatched?.();
  unsubscribePatched = null;
  boundSessionsPush = sessionsPush;
  const maybeUnsub = sessionsPush.onPatched(({ sessionId }, ownerStamp) => {
    if (!isDataOwnerPushCurrent(ownerStamp)) return;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      invalidateLocalSessionReadFlight(sessionId);
    }
  });
  if (typeof maybeUnsub === 'function') {
    unsubscribePatched = maybeUnsub;
  }
}

function flightKey(owner: DataOwnerGeneration, sessionId: string): string {
  return `${owner.generation}\u0000${owner.dataOwnerId ?? ''}\u0000${sessionId}`;
}

export function readLocalSessionInFlight(sessionId: string): Promise<Session> {
  ensureInvalidationListeners();
  const key = flightKey(getDataOwnerGeneration(), sessionId);
  const existing = inflight.get(key);
  if (existing) return existing;

  const request = window.electronAPI.localDb.sessions.get(sessionId);
  inflight.set(key, request);
  const cleanup = () => {
    if (inflight.get(key) === request) inflight.delete(key);
  };
  void request.then(cleanup, cleanup);
  return request;
}

export function invalidateLocalSessionReadFlight(sessionId?: string): void {
  if (sessionId === undefined) {
    inflight.clear();
    return;
  }
  const suffix = `\u0000${sessionId}`;
  for (const key of inflight.keys()) {
    if (key.endsWith(suffix)) inflight.delete(key);
  }
}

/** 测试用：清空残留 flight 与推送监听绑定，避免用例互相污染。 */
export function resetLocalSessionReadFlightForTests(): void {
  inflight.clear();
  unsubscribePatched?.();
  unsubscribePatched = null;
  boundSessionsPush = null;
}
