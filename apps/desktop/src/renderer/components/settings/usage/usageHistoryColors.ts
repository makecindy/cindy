import type { UsageAgentKind } from './usageHistoryStats';

const MODEL_COLORS = [
  'var(--usage-model-1)',
  'var(--usage-model-2)',
  'var(--usage-model-3)',
  'var(--usage-model-4)',
  'var(--usage-model-5)',
] as const;

export function usageHistoryModelColor(rank: number, colorCount: number): string {
  if (!Number.isInteger(rank) || rank < 0 || rank >= colorCount) return 'var(--text-tertiary)';
  const base = MODEL_COLORS[rank % MODEL_COLORS.length];
  const group = Math.floor(rank / MODEL_COLORS.length);
  if (group === 0) return base;
  const hueRotation = (group * 137.50776405) % 360;
  return `oklch(from ${base} l c calc(h + ${hueRotation.toFixed(3)}))`;
}

export function usageHistoryAgentColor(agentKind: UsageAgentKind, providerId?: string): string {
  if (agentKind === 'acp' && providerId) {
    let hash = 0;
    for (const char of providerId) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
    return usageHistoryModelColor(hash % 360, 360);
  }
  const colors: Record<UsageAgentKind, string> = {
    'claude-code': 'var(--engine-badge-cc)',
    codex: 'var(--engine-badge-codex)',
    pi: MODEL_COLORS[0],
    acp: 'var(--text-secondary)',
    media: 'var(--text-secondary)',
    auxiliary: 'var(--text-tertiary)',
  };
  return colors[agentKind];
}
