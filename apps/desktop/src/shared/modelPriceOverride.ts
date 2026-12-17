import type { AgentKind } from '@cindy/model-providers';

import type { ModelPriceQuote, MoneyCurrency } from './regionalMoney.js';

export interface ModelPriceOverrideTarget {
  providerId: string;
  agent: AgentKind;
  modelId: string;
}

export interface ModelPriceOverrideValues {
  currency?: MoneyCurrency;
  inputPerMtok?: number;
  outputPerMtok?: number;
  cacheReadPerMtok?: number | null;
  cacheCreatePerMtok?: number | null;
}

export interface ModelPriceOverrideDesiredQuote {
  currency: MoneyCurrency;
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok?: number | null;
  cacheCreatePerMtok?: number | null;
}

export interface ModelPriceOverrideView {
  target: ModelPriceOverrideTarget;
  editable: boolean;
  reference: ModelPriceQuote | null;
  effective: ModelPriceQuote | null;
  override: ModelPriceOverrideValues | null;
  conflict: boolean;
  registryUpdatedAt: string | null;
  allowedCurrencies: MoneyCurrency[];
}
