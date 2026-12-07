import type { CodexContextWindowInfo } from '@cindy/maker-core';
import type { ModelPriceOverrideTarget } from './modelPriceOverride';
import type { AgentKind, ProviderView } from '@cindy/model-providers';

export const DEFAULT_MODEL_COMPACTION_PCT = 90;
export const MIN_MODEL_COMPACTION_PCT = 50;
export const MAX_MODEL_COMPACTION_PCT = 95;
/** 全局自动压缩比例（#12517）的可选上限；下限与模型层同为 50，缺省 = 内置 90。 */
export const MAX_GLOBAL_COMPACTION_PCT = 90;
/** 压缩比例生效来源：模型自定义 > 继承全局 > 内置默认（解析序同此）。 */
export type ModelCompactionSource = 'custom' | 'global' | 'default';

export function parseContextTokenInput(input: string): number | null {
  const match = input.trim().match(/^(\d+(?:\.\d+)?)\s*(k|m|万|萬|tokens?)?$/i);
  if (!match) return null;
  const unit = match[2]?.toLowerCase();
  const places = unit === 'k' ? 3 : unit === 'm' ? 6 : unit === '万' || unit === '萬' ? 4 : 0;
  const [whole, fraction = ''] = match[1].split('.');
  if (/[1-9]/.test(fraction.slice(places))) return null;
  const tokens = Number(whole + fraction.slice(0, places).padEnd(places, '0'));
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

export function modelCompactionTarget(
  provider: Pick<ProviderView, 'id' | 'routing'>,
  agent: AgentKind,
  modelId: string,
): { providerId: string; modelId: string } {
  const prefix = provider.routing[agent]?.modelPrefixes?.find((value) => modelId.startsWith(value));
  return { providerId: provider.id, modelId: prefix ? modelId.slice(prefix.length) : modelId };
}

export interface ModelContextLimitTarget extends ModelPriceOverrideTarget {
  sessionId?: string;
  relatedTargets?: ModelPriceOverrideTarget[];
}
export interface ModelContextLimitOwner {
  dataOwnerId: string | null;
  ownerGeneration: number;
}
export interface ModelContextLimitView {
  compaction?: {
    pct: number;
    isCustomized: boolean;
    /** 生效来源；UI（设置页/上下文圆环）以同一口径展示。 */
    source: ModelCompactionSource;
  };
  codexContext?: CodexContextWindowInfo | null;
  limit: number | null;
  isCustomized: boolean;
  mixed?: boolean;
}
