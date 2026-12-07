/**
 * 任务级上下文窗口档位的控制投影（AI 任务工具用；纯函数，Desktop 与 Node Host 共用）。
 *
 * 档位表与上下文圆环浮层同一份推导（`resolveContextWindowBudgetTiers`），写入与界面同一条链路
 * （register.ts `commitSessionContextWindowBudget`）。这里只负责把「用户想要的窗口」翻译成界面
 * 会写入的预算值：选「模型默认」写 null，不把默认值快照进任务；超过上限的值拒绝而不是静默夹紧。
 */
import type { AgentKind } from '@cindy/maker-core';
import {
  contextWindowBudgetTierPercent,
  MAX_CONTEXT_WINDOW_BUDGET,
  MIN_CONTEXT_WINDOW_BUDGET,
  normalizeContextWindowBudget,
  resolveContextWindowBudgetTiers,
} from '../../shared/sessionContextWindowBudget.js';
import type { SessionContextWindowBounds } from '../../shared/sessionContextWindowBounds.js';

/** 宿主读到的原始事实：任务当前路由、该路由的权威边界与模型级压缩阈值。 */
export interface SessionContextWindowSource {
  agent: AgentKind;
  providerId: string | null;
  modelId: string;
  bounds: SessionContextWindowBounds | null;
  /** 该路由的自动压缩阈值（百分比，模型级设置）；未知为 null。 */
  compactionPercent: number | null;
  /** 活实例上报的工作窗口；没有活实例或未上报时缺省。 */
  runtimeWindow?: number | null;
}

export interface SessionContextWindowOptionView {
  tokens: number;
  /** default = 模型默认（选它即恢复默认）；percent = 占上限的比例档；current = 已存值不在档位里时补的当前档。 */
  kind: 'default' | 'percent' | 'current';
  /** 占上限的百分比；上限未知时为 null。 */
  percent: number | null;
}

export interface SessionContextWindowView {
  harness: AgentKind;
  model: string;
  providerId: string | null;
  /** false = 路由未知或有歧义，没有可靠档位（只能恢复默认）。 */
  available: boolean;
  /**
   * 任务当前的窗口（tokens）：有可靠档位时是选中的那一档；本机解不出这条路由时（例如引擎和线路在
   * 同账号另一台电脑上，由那台收敛预算）以活实例实际上报的窗口为准，没有活实例才退回保存值。
   */
  currentWindow: number | null;
  /** 恢复默认后会得到的窗口。 */
  defaultWindow: number | null;
  /** 任务能设的最大窗口（目录物理上限与模型级上限取更紧者）；null = 没有已知上限。 */
  maxWindow: number | null;
  /** 用户是否给这个任务单独设过窗口。 */
  customized: boolean;
  /** 已存的原始任务预算；null = 跟随默认。 */
  budget: number | null;
  /** 同一路由上用户设过的模型级上限（全局，影响所有任务）。 */
  modelLimit: number | null;
  options: SessionContextWindowOptionView[];
  /** 模型级自动压缩阈值（百分比，全局设置）；未知为 null。 */
  compactionPercent: number | null;
}

export function projectSessionContextWindow(source: SessionContextWindowSource): SessionContextWindowView {
  const bounds = source.bounds;
  const storedBudget = normalizeContextWindowBudget(bounds?.budget ?? null);
  const tiers = resolveContextWindowBudgetTiers({
    defaultWindow: bounds?.defaultWindow ?? null,
    maxWindow: bounds?.maxWindow ?? null,
    modelLimit: bounds?.modelLimit ?? null,
    effectiveWindowsReported: bounds?.effectiveWindowsReported === true,
    maxEffectiveWindow: bounds?.maxEffectiveWindow ?? null,
    defaultEffectiveWindow: bounds?.defaultEffectiveWindow ?? null,
    storedBudget,
  });
  const available = tiers.defaultTokens !== null && tiers.options.length > 0 && tiers.selectedTokens !== null;
  const runtimeWindow = typeof source.runtimeWindow === 'number' && Number.isFinite(source.runtimeWindow)
    && source.runtimeWindow > 0 ? Math.round(source.runtimeWindow) : null;
  return {
    harness: source.agent,
    model: source.modelId,
    providerId: bounds?.providerId ?? source.providerId,
    available,
    currentWindow: available ? tiers.selectedTokens : (runtimeWindow ?? tiers.selectedTokens),
    defaultWindow: tiers.defaultTokens,
    maxWindow: tiers.ceiling,
    customized: bounds?.budgetCustomized === true && storedBudget !== null,
    budget: storedBudget,
    modelLimit: bounds?.modelLimit ?? null,
    options: available
      ? tiers.options.map((option) => ({
          tokens: option.tokens,
          kind: option.kind,
          percent: option.kind === 'current' ? null : contextWindowBudgetTierPercent(option.tokens, tiers.percentBase),
        }))
      : [],
    compactionPercent: source.compactionPercent,
  };
}

export type SessionContextWindowRequest = number | 'default' | 'max';

/**
 * 把请求翻译成要写入的任务预算（null = 跟随默认），规则与界面一致：
 * 选中「模型默认」那一档写 null；显式值必须是 [MIN, MAX] 内的整数，且不能超过任务能设的上限。
 */
export function resolveSessionContextWindowBudget(
  view: SessionContextWindowView,
  request: SessionContextWindowRequest,
): { ok: true; budget: number | null } | { ok: false; message: string } {
  if (request === 'default') return { ok: true, budget: null };
  if (!view.available) {
    return { ok: false, message: '这个任务当前的模型路由没有可靠的窗口边界，只能恢复默认（window="default"）。' };
  }
  let tokens: number;
  if (request === 'max') {
    if (view.maxWindow === null) {
      return { ok: false, message: '这条路由没有已知的窗口上限，请传具体的 tokens 数。' };
    }
    tokens = view.maxWindow;
  } else {
    if (!Number.isInteger(request) || request < MIN_CONTEXT_WINDOW_BUDGET || request > MAX_CONTEXT_WINDOW_BUDGET) {
      return { ok: false, message: `窗口必须是 ${MIN_CONTEXT_WINDOW_BUDGET} 到 ${MAX_CONTEXT_WINDOW_BUDGET} 之间的整数 tokens，或 "default" / "max"。` };
    }
    if (request === view.defaultWindow) return { ok: true, budget: null };
    if (view.maxWindow !== null && request > view.maxWindow) {
      return { ok: false, message: `超过这个任务能用的上限 ${view.maxWindow} tokens。要更大的上限请先在模型设置里调整该模型的上下文上限。` };
    }
    tokens = request;
  }
  return { ok: true, budget: tokens === view.defaultWindow ? null : tokens };
}
