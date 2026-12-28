import type { ProviderShareMemberBudget, ProviderShareBudgetStatus } from './providerShareBudget.js';
export type RemoteModelSelection = string[] | null;

export const MAX_SHARE_RESERVE_PERCENT = 99;
export const DEFAULT_SHARE_RESERVE_PERCENT: number | null = null;
export const DEFAULT_SHARE_RESERVE_ACTION = 'block' as const;
export type ShareReserveAction = typeof DEFAULT_SHARE_RESERVE_ACTION;

export function isShareReservePercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_SHARE_RESERVE_PERCENT;
}

export interface RemoteModelAccessView {
  version: 1;
  providerName?: string;
  memberBudget?: ProviderShareMemberBudget | null;
  budgetStatus?: ProviderShareBudgetStatus;
  budgetSupported?: boolean;
  budgetAvailable?: boolean;
  budgetModelIds?: string[];
  recommendationModelIds?: string[];
  shareReserveSupported?: boolean;
  shareReservePercent?: number | null;
  shareReserveAction?: ShareReserveAction;
  inheritedReservePercent?: number;
  models: RemoteModelSelection;
  providerModels: RemoteModelSelection;
  availableModels: Array<{ id: string; name: string }>;
}

export function isRemoteModelSelection(value: unknown): value is RemoteModelSelection {
  return value === null || (Array.isArray(value) && value.length <= 4096
    && value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 512 && id.trim() === id)
    && new Set(value).size === value.length);
}
