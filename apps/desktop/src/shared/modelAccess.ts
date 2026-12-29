import type { ModelDisplayPricing, RealtimeEndpoint, RealtimePurpose, RealtimeVoiceDefaults } from '@cindy/model-providers';
export type { RealtimeVoiceDefaults };

export type ModelAccessSyncState =
  | 'idle'
  | 'syncing'
  | 'ok'
  | 'failed'
  | 'disabled'
  | 'unsupported';

export type ModelAccessCredentialSource = 'server' | 'manual';

export type ModelAccessAccountTier = 'free' | 'paid' | 'not_applicable';

export interface ModelAccessStatus {
  state: ModelAccessSyncState;
  errorCode?: string;
  source: ModelAccessCredentialSource | null;
  endpoint: string | null;
  accountTier: ModelAccessAccountTier | null;
}

export interface ModelAccessBalance {
  debtCredits?: string;
  planCredits: string;
  purchasedCredits: string;
  promotionalCredits: string;
  available: string;
  scale: 9;
  observedAt: string;
}

export interface ModelAccessCreditPoolUsage {
  remaining: string;
  used: string | null;
  total: string | null;
}

export type ModelAccessPromotionalGrantState = 'active' | 'depleted' | 'expired' | 'voided';

export type ModelAccessPromotionalGrantSource =
  | {
      type: 'gift_card';
      senderName: string;
    }
  | { type: 'subscription_rollover' };

export interface ModelAccessPromotionalGrantUsage {
  grantId: string;
  displayName: string | null;
  source?: ModelAccessPromotionalGrantSource | null;
  originalAmount: string;
  usedAmount: string;
  remainingAmount: string;
  expiresAt: string;
  state: ModelAccessPromotionalGrantState;
}

export interface ModelAccessCreditUsage {
  debtCredits?: string;
  available: string;
  plan: ModelAccessCreditPoolUsage;
  purchased: ModelAccessCreditPoolUsage;
  promotional: ModelAccessCreditPoolUsage;
  promotionalGrants: ModelAccessPromotionalGrantUsage[];
  promotionalGrantsComplete: boolean;
  promotionalGrantConsistency: 'OBSERVED';
  ledgerUpdatedAt: string | null;
  scale: 9;
  observedAt: string;
}

export const MODEL_ACCESS_STATUS_CHANNEL = 'model-access:status-change';

export interface ModelAccessAgentOverride {
  contextWindow?: number;
  efforts?: string[];
  defaultEffort?: string | null;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  wireProtocol?:
    | 'anthropic-messages'
    | 'openai-responses'
    | 'openai-completions'
    | 'google-generative-ai';
}

export interface ModelGroupTieredPricing {
  range: [number, number];
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  cacheReadInputTokenCost?: number;
  cacheCreationInputTokenCost?: number;
}

export interface ModelGroupPricing {
  costDiscount?: number;
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  inputCostPerTokenPriority?: number;
  outputCostPerTokenPriority?: number;
  cacheReadInputTokenCost?: number;
  cacheReadInputTokenCostPriority?: number;
  cacheCreationInputTokenCost?: number;
  inputCostPerTokenAbove200kTokens?: number;
  outputCostPerTokenAbove200kTokens?: number;
  cacheReadInputTokenCostAbove200kTokens?: number;
  inputCostPerTokenAbove200kTokensPriority?: number;
  outputCostPerTokenAbove200kTokensPriority?: number;
  cacheReadInputTokenCostAbove200kTokensPriority?: number;
  inputCostPerTokenAbove272kTokens?: number;
  outputCostPerTokenAbove272kTokens?: number;
  cacheReadInputTokenCostAbove272kTokens?: number;
  inputCostPerTokenAbove272kTokensPriority?: number;
  outputCostPerTokenAbove272kTokensPriority?: number;
  cacheReadInputTokenCostAbove272kTokensPriority?: number;
  inputCostPerCharacter?: number;
  outputCostPerCharacter?: number;
  inputCostPerSecond?: number;
  outputCostPerSecond?: number;
  inputCostPerAudioToken?: number;
  outputCostPerAudioToken?: number;
  inputCostPerAudioPerSecond?: number;
  outputCostPerAudioPerSecond?: number;
  inputCostPerImage?: number;
  outputCostPerImage?: number;
  inputCostPerImageToken?: number;
  outputCostPerImageToken?: number;
  cacheReadInputImageTokenCost?: number;
  inputCostPerVideoPerSecond?: number;
  outputCostPerVideoPerSecond?: number;
  tieredPricing?: ModelGroupTieredPricing[];
}

export interface ModelAccessGatewayModel extends ModelGroupPricing {
  realtimePurpose?: RealtimePurpose;
  realtimeEndpoints?: RealtimeEndpoint[];
  displayPricing?: ModelDisplayPricing;
  id: string;
  availability?: 'available' | 'requires_payment';
  silentSwitch?: boolean;
  mode?: string;
  currency?: 'USD' | 'CNY';
  agents?: ('claude-code' | 'codex' | 'pi')[];
  name?: string;
  group?: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  modalities?: { input: string[]; output: string[] };
  efforts?: string[];
  defaultEffort?: string | null;
  sortOrder?: number;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
  icon?: string;
  perAgent?: Partial<Record<'claude-code' | 'codex' | 'pi', ModelAccessAgentOverride>>;
}

export interface ModelAccessModelsResponse {
  schemaVersion: 1 | 2 | 3 | 4 | 5;
  accountTier?: ModelAccessAccountTier;
  models: ModelAccessGatewayModel[];
  realtimeVoiceDefaults?: RealtimeVoiceDefaults;
  exchangeRate?: { base: 'USD'; quote: 'CNY'; rate: number; publishedAt: string };
}

export interface ByokStatus {
  state: 'idle' | 'syncing' | 'ready' | 'failed';
  providers: { providerId: string; state: 'ready' | 'pending' | 'unavailable' }[];
}

export interface ByokRetryStatus extends ByokStatus {
  bindingRetry?: 'unconfirmed';
}

export interface ByokQuotaGroup {
  daily?: boolean;
  weekly?: boolean;
  accessGroupId: string;
  name: string;
  models: string[];
  modelIds: string[];
  limit: number;
  spend: number;
  resetAt: string | null;
}

export interface ByokGroupQuotaSnapshot {
  organizationId: string;
  currency: 'CNY' | 'USD';
  groups: ByokQuotaGroup[];
  consoleUsageUrl: string | null;
}
