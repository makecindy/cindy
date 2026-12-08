import type { ModelPricingMap } from './modelPricingCore.js';
import {
  getClaudeSubscriptionValuePrice,
  getCodexProviderSubscriptionValuePrice,
  getCodexSubscriptionValuePrice,
  getSubscriptionDirectValuePrice,
  type ModelPriceOverridesSnapshot,
} from './referenceModelPricingCore.js';
import type { ModelPriceQuote } from '../../shared/regionalMoney.js';

const CODEX_BILLING_MODEL_SUFFIX_RE = /#billing=(api|subscription)$/;

export function displayModelName(model: string): string {
  return model.replace(CODEX_BILLING_MODEL_SUFFIX_RE, '');
}

export function isSubscriptionUsageModel(model: string): boolean {
  return model.endsWith('#billing=subscription');
}

export function codexApiUsageModelKey(model: string): string {
  return `${displayModelName(model)}#billing=api`;
}

export function codexSubscriptionUsageModelKey(model: string): string {
  return `${displayModelName(model)}#billing=subscription`;
}

export function claudeSubscriptionUsageModelKey(model: string): string {
  return `${displayModelName(model)}#billing=subscription`;
}

export function piSubscriptionUsageModelKey(model: string): string {
  return `${displayModelName(model)}#billing=subscription`;
}

export function getSubscriptionValuePriceFor(
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp' | 'media' | 'auxiliary',
  model: string,
  pricing: ModelPricingMap | null,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  if (agentKind === 'acp' || agentKind === 'media' || agentKind === 'auxiliary') return undefined;
  if (agentKind === 'codex') {
    return (
      getSubscriptionDirectValuePrice(model, 'codex', pricing, at, overrides) ??
      getCodexSubscriptionValuePrice(model, pricing, at, overrides) ??
      getCodexProviderSubscriptionValuePrice('anthropic', model, pricing, at, overrides)
    );
  }
  if (agentKind === 'pi') {
    return (
      getSubscriptionDirectValuePrice(model, 'pi', pricing, at, overrides) ??
      getCodexSubscriptionValuePrice(model, pricing, at, overrides) ??
      getClaudeSubscriptionValuePrice(model, pricing, at, overrides)
    );
  }
  return (
    getSubscriptionDirectValuePrice(model, 'claude-code', pricing, at, overrides) ??
    getClaudeSubscriptionValuePrice(model, pricing, at, overrides)
  );
}
