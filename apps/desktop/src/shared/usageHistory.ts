import type { YearlyProviderCounts } from '@cindy/maker-shared/recap-connections';
import type { MoneyCurrency, RegionalMoney } from './regionalMoney.js';
import type { UsagePluginEngine } from './usagePluginEngine.js';

export type UsageDeviceStatus =
  | 'ok'
  | 'syncing'
  | 'offline'
  | 'remote-disabled'
  | 'unsupported'
  | 'error';

export interface UsageDeviceSummary {
  deviceId: string;
  name: string;
  platform: string | null;
  isSelf: boolean;
  syncedAt: number | null;
  status: UsageDeviceStatus;
}

export interface UsageHistoryDay {
  day: string;
  money: RegionalMoney;
  tokens: number;
}

export interface UsageHistoryModel extends UsagePluginEngine {
  modelLabel?: string;
  acpMissingPrice?: boolean;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp' | 'media' | 'auxiliary';
  model: string;
  money: RegionalMoney;
  estimatedMoney: RegionalMoney | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface UsageHistoryModelDay extends UsagePluginEngine {
  modelLabel?: string;
  acpHasEstimate?: boolean;
  acpMissingPrice?: boolean;
  requestCount?: number;
  source?: string;
  day: string;
  agentKind: UsageHistoryModel['agentKind'];
  model: string;
  money: RegionalMoney;
  apiMoney: RegionalMoney;
  subscriptionEstimateMoney: RegionalMoney;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface UsageHistoryPayload {
  currencies?: MoneyCurrency[];
  generatedAt: number;
  todayKey: string;
  stale?: boolean;
  estimatesPending: boolean;
  days: UsageHistoryDay[];
  modelDaily: UsageHistoryModelDay[];
  models: UsageHistoryModel[];
  streak: { current: number; longest: number };
  totals: {
    today: RegionalMoney;
    last30Days: RegionalMoney;
    last30DaysWithEstimatedValue: RegionalMoney;
    last30DaysEstimatedValue: RegionalMoney;
    todayTokens: number;
    last30DaysTokens: number;
  };
  anomaly: { isAnomalous: boolean; trailing7DayAvg: RegionalMoney | null };
  devices?: UsageDeviceSummary[];
  activeComputersByYear?: Record<string, number>;
  providersByYear?: YearlyProviderCounts;
  devicesSyncing?: boolean;
  peerVersion?: number;
  taskDaily?: UsageHistoryTaskDay[];
  tasks?: UsageHistoryTask[];
}

export interface UsageHistoryTaskDay {
  auxiliaryTokens?: number;
  day: string;
  taskKey: string;
  tokens: number;
}

export interface UsageHistoryTask {
  modelLabel?: string;
  taskKey: string;
  deviceId: string;
  sessionId: string;
  title: string;
  model: string;
  providerId: string | null;
  source?: string | null;
  contextTokens: number;
  contextWindow: number;
  lastActiveAt: number;
}
