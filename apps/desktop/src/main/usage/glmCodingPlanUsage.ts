/**
 * 智谱 GLM Coding Plan 的来源判定 ——「Coding Plan 默认不采信报错原文里的时刻」的唯一例外。
 *
 * 判据是**这一轮实际走的那条路由**，不是报错文案，也不是「这个供应商有没有套餐」：
 * 同一个供应商可以同时配 Coding Plan 接入端点（`/api/anthropic`、`/api/coding/*`）与按量
 * 付费端点（`/api/paas/*`），前者有 5 小时 / 每周周期额度，后者的 429 是分钟级速率限制。
 * 「设置页显示查看套餐用量」只需要知道供应商有没有套餐；索要排期必须知道失败的那一轮走
 * 的是不是套餐端点——两者口径不同，所以这里不复用供应商级判定，而是按本轮引擎 × 模型的
 * 最终上游解析（`providerRoutingForModel`），再过同一份「是不是套餐端点」的判定
 * （`isZhipuCodingPlanRoute`）。
 *
 * 走代理 / 自定义域名的连接不认（key 属于代理，不属于官方套餐账户）。
 */

import type { AgentKind } from '@cindy/model-providers';
import { isZhipuCodingPlanRoute } from '../../shared/providerAccountUsage.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { providerRoutingForModel } from '../maker-host/provider-route.js';

/**
 * 本轮（供应商 × 引擎 × 模型）实际使用的上游是不是智谱 GLM Coding Plan 的接入端点。
 *
 * @param providerId 会话路由里的来源 id（本机目录里的 provider id）。
 * @param agentKind  本轮引擎；同一供应商各引擎的上游可以不同。
 * @param modelId    本轮模型 id；模型级路由覆盖会改变最终上游。
 */
export function isGlmCodingPlanTurnRoute(
  providerId: string | null | undefined,
  agentKind: AgentKind,
  modelId?: string | null,
): boolean {
  if (!providerId) return false;
  const provider = getActiveCatalog().providers.find(entry => entry.id === providerId);
  if (!provider) return false;
  try {
    const route = providerRoutingForModel(provider, agentKind, modelId ?? undefined);
    return route ? isZhipuCodingPlanRoute(route) : false;
  } catch {
    // 模型接口不可用等异常不是「来源是套餐」，按不采信处理。
    return false;
  }
}