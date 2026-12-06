/**
 * 输入框模型药丸的展示名缓存(AsyncStorage,按账号分区)。
 *
 * 冷启动、刚新建远端任务或被控电脑目录还没返回时,药丸先显示上次目录查到的可读名,
 * 不露模型 ID 的尾段。规则与上限见 @cindy/maker-shared/model-name-cache:
 * 只在目录**尚未返回且没有失败**时借用;只把目录真正查到的名字写进来;
 * 显式来源不跨供应商借名;换账号/登出时上一账号的数据删除,在途回写作废。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';

import { createModelNameCache } from '@cindy/maker-shared/model-name-cache';

import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

export const MOBILE_MODEL_DISPLAY_NAME_PREFIX = 'cindy.mobile.model-display-names.v1.';

const cache = createModelNameCache({
  storage: AsyncStorage,
  keyPrefix: MOBILE_MODEL_DISPLAY_NAME_PREFIX,
});

let activeAccountKey = '';
function syncOwner(): void {
  const accountKey = getMobileAuthOwner().accountKey;
  if (accountKey === activeAccountKey) return;
  const previous = activeAccountKey;
  activeAccountKey = accountKey;
  cache.setScope(accountKey || null);
  if (previous) void cache.clearScope(previous);
}
subscribeMobileAuthOwner(syncOwner);
syncOwner();

export interface ModelDisplayCatalogState {
  loading: boolean;
  error: string | null;
  /** 只有被控电脑自己的目录带这个信号;另一台电脑的目录用 loading 表示还没返回。 */
  ready?: boolean;
}

/** 目录还没返回、也没有失败:这时才可以借用缓存名。失败态要原样露出来。 */
export function isModelCatalogPending(catalog: ModelDisplayCatalogState): boolean {
  return !catalog.error && (catalog.loading || catalog.ready === false);
}

export interface ModelDisplayNameTarget {
  /** 执行这个模型的电脑。 */
  deviceId: string | null;
  providerId: string | null;
  agentKind: string;
  modelId: string;
}

/**
 * 药丸用的模型名:目录名优先;目录尚未返回时用缓存名;目录查到名字时记下来。
 * target 为 null(插件引擎、没选模型等)时只返回目录名。
 */
export function useModelDisplayName(
  target: ModelDisplayNameTarget | null,
  catalogName: string | undefined,
  catalogPending: boolean,
  catalogProviderId: string | undefined,
): string | undefined {
  useSyncExternalStore(cache.subscribe, cache.getVersion, cache.getVersion);
  const generation = cache.getGeneration();
  const deviceId = target?.deviceId ?? null;
  const providerId = target?.providerId ?? null;
  const agentKind = target?.agentKind ?? '';
  const modelId = target?.modelId ?? '';
  const enabled = !!target;
  const nameToCache = providerId === null || providerId === catalogProviderId ? catalogName : undefined;
  useEffect(() => {
    if (!enabled || !nameToCache) return;
    cache.record({ deviceId, providerId, agentKind, modelId }, nameToCache, generation);
    // 代次只取目录名/目标变化那次渲染的值:换账号后的重渲染带着新代次,但目录名仍是旧账号
    // 读到的,不能因代次变化重新写入(否则旧账号的名字会落进新账号)。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, deviceId, providerId, agentKind, modelId, nameToCache]);
  if (catalogName) return catalogName;
  return enabled && catalogPending ? cache.get({ deviceId, providerId, agentKind, modelId }) : undefined;
}

/** 测试与退到后台前:等待排队的读写完成。 */
export function flushModelDisplayNameCache(): Promise<void> {
  return cache.flush();
}
