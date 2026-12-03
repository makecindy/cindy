/**
 * 从已连接供应商里摊平出「引擎 / 来源 / 模型 / 推理档」四元组。
 *
 * 单独一个文件是为了让面板保持“只导出组件”——同一个模块里还导出普通函数时，
 * Vite 的 Fast Refresh 会整页刷新。
 */
import type { CatalogRouteEntry } from '@cindy/model-providers';

interface ProviderModelList {
  id: string;
  efforts?: string[];
}

export interface ProviderView {
  id: string;
  connected?: boolean;
  models?: Record<string, ProviderModelList[] | undefined>;
}

/** 从已连接供应商里摊平出“引擎 / 来源 / 模型 / 推理档”四元组。 */
export function catalogEntriesFromProviders(providers: readonly ProviderView[]): CatalogRouteEntry[] {
  const entries: CatalogRouteEntry[] = [];
  for (const provider of providers) {
    if (provider.connected === false) continue;
    for (const [engine, list] of Object.entries(provider.models ?? {}) as Array<[string, ProviderModelList[] | undefined]>) {
      for (const model of list ?? []) {
        entries.push({
          engine,
          provider: provider.id,
          model: model.id,
          efforts: Array.isArray(model.efforts) ? model.efforts : [],
        });
      }
    }
  }
  return entries;
}

