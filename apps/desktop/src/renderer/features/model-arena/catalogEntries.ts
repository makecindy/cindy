/**
 * 从已连接供应商里摊平出「引擎 / 来源 / 模型 / 推理档」四元组。
 *
 * 单独一个文件是为了让面板保持"只导出组件"——同一个模块里还导出普通函数时，
 * Vite 的 Fast Refresh 会整页刷新。
 *
 * 过滤规则不在这里写：直接复用 `@cindy/model-providers` 的 `routableRoutes()`，
 * 榜单与派单候选才不会对"这条路线能不能用"给出两个答案。
 */
import { routableRoutes, type CatalogRouteEntry, type ProviderView } from '@cindy/model-providers';

/** 从已连接供应商里摊平出“引擎 / 来源 / 模型 / 推理档”四元组。 */
export function catalogEntriesFromProviders(providers: readonly ProviderView[]): CatalogRouteEntry[] {
  return routableRoutes(providers).map((route) => ({
    engine: route.engine,
    provider: route.provider,
    model: route.model,
    efforts: [...route.efforts],
  }));
}
