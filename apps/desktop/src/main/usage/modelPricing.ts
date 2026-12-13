import { app, BrowserWindow } from 'electron';

import { getClientEndpoint } from '../clientEndpointsService.js';
import { resolveOwnerScopedSecretStorageKey } from '../secrets/providerSecretStore.js';
import {
  hydrateAccountCurrency,
  noteActiveAccount,
  rememberAccountCurrency,
} from './accountCurrencyStore.js';
import { createModelPricing } from './modelPricingCore.js';
import { followReferenceModelPricingAfterProviderChange } from './referenceModelPricing.js';

export { getModelPriceQuote, MODEL_PRICING_CHANGED_CHANNEL } from './modelPricingCore.js';
export type { ModelPrice, ModelPricingMap } from './modelPricingCore.js';

const desktopModelPricing = createModelPricing({
  app: { getPath: (name) => app.getPath(name) },
  BrowserWindow: { getAllWindows: () => BrowserWindow.getAllWindows() },
  getClientEndpoint: (key) => getClientEndpoint(key),
  resolveOwnerScopedSecretStorageKey: (storageKey) => resolveOwnerScopedSecretStorageKey(storageKey),
  hydrateAccountCurrency: (...args) => hydrateAccountCurrency(...args),
  noteActiveAccount: (...args) => noteActiveAccount(...args),
  rememberAccountCurrency: (...args) => rememberAccountCurrency(...args),
  onLedgerCurrencyChanged: () => followReferenceModelPricingAfterProviderChange(),
});
type Instance = typeof desktopModelPricing;

export function replaceGatewayModelPricing(...args: Parameters<Instance['replaceGatewayModelPricing']>): ReturnType<Instance['replaceGatewayModelPricing']> {
  return desktopModelPricing.replaceGatewayModelPricing(...args);
}

export function clearGatewayModelPricing(): void {
  desktopModelPricing.clearGatewayModelPricing();
}

export function trackGatewayModelPricingSync(...args: Parameters<Instance['trackGatewayModelPricingSync']>): void {
  desktopModelPricing.trackGatewayModelPricingSync(...args);
}

export function isModelPricingRefreshInFlight(): boolean {
  return desktopModelPricing.isModelPricingRefreshInFlight();
}

export function getGatewayModelPricing(): ReturnType<Instance['getGatewayModelPricing']> {
  return desktopModelPricing.getGatewayModelPricing();
}

export function getGatewayAccountCurrency(...args: Parameters<Instance['getGatewayAccountCurrency']>): ReturnType<Instance['getGatewayAccountCurrency']> {
  return desktopModelPricing.getGatewayAccountCurrency(...args);
}

export function getGatewayMediaBillingCurrency(): ReturnType<Instance['getGatewayMediaBillingCurrency']> {
  return desktopModelPricing.getGatewayMediaBillingCurrency();
}

export function getGatewayModelPricingForModel(): ReturnType<Instance['getGatewayModelPricingForModel']> {
  return desktopModelPricing.getGatewayModelPricingForModel();
}

export function prewarmModelPricing(): Promise<void> {
  return desktopModelPricing.prewarmModelPricing();
}

export function __resetModelPricingCacheForTesting(): void {
  desktopModelPricing.__resetModelPricingCacheForTesting();
}
