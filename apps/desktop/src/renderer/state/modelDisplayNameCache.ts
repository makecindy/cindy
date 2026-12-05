/**
 * 模型选择器 trigger 的展示名缓存(renderer localStorage,按 dataOwnerId 分区)。
 *
 * 冷启动、刚新建远端任务或目标目录还没返回时,trigger 用上次权威目录查到的可读名,
 * 不露原始模型 ID。规则与上限见 @cindy/maker-shared/model-name-cache。
 * 换账号/登出时上一账号的数据随即删除,代次递增让旧窗口的回写作废。
 */
import {
  createModelNameCache,
  type ModelNameCacheKey,
  type ModelNameCacheStorage,
} from '@cindy/maker-shared/model-name-cache';

export const MODEL_DISPLAY_NAME_STORAGE_PREFIX = 'cindy:modelDisplayNames:v1:';

const browserStorage: ModelNameCacheStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};

const cache = createModelNameCache({
  storage: typeof window !== 'undefined' ? browserStorage : null,
  keyPrefix: MODEL_DISPLAY_NAME_STORAGE_PREFIX,
});

let activeOwnerId: string | null = null;

/** 随认证 dataOwnerId 切换(与 providerModelMemory 等同一处调用)。 */
export function setModelDisplayNameCacheOwner(ownerId: string | null): void {
  const next = typeof ownerId === 'string' && ownerId.trim() ? ownerId.trim() : null;
  if (next === activeOwnerId) return;
  const previous = activeOwnerId;
  activeOwnerId = next;
  cache.setScope(next);
  if (previous) void cache.clearScope(previous);
}

/** 当前代次;在渲染时捕获,写入时带回,换账号后旧组件的写入会被丢弃。 */
export function getModelDisplayNameCacheGeneration(): number {
  return cache.getGeneration();
}

export function readCachedModelDisplayName(key: ModelNameCacheKey): string | undefined {
  return cache.get(key);
}

/** 只能传权威目录真正查到的名字;本机回退名、缓存名、诊断名都不能写回来。 */
export function recordModelDisplayName(key: ModelNameCacheKey, name: string, generation: number): void {
  cache.record(key, name, generation);
}

/** 测试用:等待排队的写入完成。 */
export function flushModelDisplayNameCache(): Promise<void> {
  return cache.flush();
}
