import { usageEngineKey } from '../../../shared/usagePluginEngine';

export const USAGE_TOP_MODELS = 5;

const RANK_MIX = [1, 0.75, 0.55, 0.4, 0.3, 0.18];

export function usageRankColor(rank: number): string {
  const mix = RANK_MIX[Math.min(rank, RANK_MIX.length - 1)];
  return `color-mix(in srgb, var(--accent-emphasis) ${mix * 100}%, var(--surface-chip))`;
}

export function usageModelKey(agentKind: string, model: string, providerId?: string): string {
  return `${usageEngineKey(agentKind, providerId)} ${model}`;
}

export function usageRankOf(colorOrder: string[], key: string): number {
  const idx = colorOrder.indexOf(key);
  return idx >= 0 ? idx : colorOrder.length;
}
