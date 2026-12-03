/**
 * 从已连接供应商里摊平出「引擎 / 来源 / 模型 / 推理档」四元组。
 *
 * 单独一个文件是为了让面板保持“只导出组件”——同一个模块里还导出普通函数时，
 * Vite 的 Fast Refresh 会整页刷新。
 *
 * 摊平的可用性口径与派单候选一致：停用的供应商、停用的模型不进榜；
 * 目录没声明档位的模型保留为 `efforts: []`（榜单会把它当成“不替任何档位背书”）。
 */
import type { CatalogRouteEntry, ProviderView } from '@cindy/model-providers';

/** 从已连接供应商里摊平出“引擎 / 来源 / 模型 / 推理档”四元组。 */
export function catalogEntriesFromProviders(providers: readonly ProviderView[]): CatalogRouteEntry[] {
  const entries: CatalogRouteEntry[] = [];
  for (const provider of providers) {
    if (provider.connected === false || provider.suspended === true || provider.removed === true) continue;
    for (const [engine, list] of Object.entries(provider.models ?? {})) {
      // 引擎路线被关掉时，榜单也不能说它可用：试算那边已经跳过这条路线。
      if (provider.routing?.[engine as keyof typeof provider.routing]?.disabled === true) continue;
      for (const model of list ?? []) {
        if (model.disabled === true) continue;
        entries.push({
          engine,
          provider: provider.id,
          model: model.id,
          efforts: model.effortsUnknown === true ? [] : [...model.efforts],
        });
      }
    }
  }
  return entries;
}
