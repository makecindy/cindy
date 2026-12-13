import type { Catalog } from '@cindy/model-providers';
import { BrowserWindow } from 'electron';
import type { ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { createLogger } from '../logger.js';
import { notifyUsagePricingChanged } from './pricingChanges.js';

import { getReferenceModelPricing, REFERENCE_MODEL_PRICING_CHANGED_CHANNEL } from './referenceModelPricingCore.js';

export * from './referenceModelPricingCore.js';

const log = createLogger('referenceModelPricing');

let displayProviders: (() => Catalog['providers']) | null = null;

export function setReferencePricingDisplayProviders(source: (() => Catalog['providers']) | null): void {
  displayProviders = source;
}

export function displayPricingProvider(providerId: string) {
  return displayProviders?.().find(provider => provider.id === providerId);
}

export function getDisplayReferenceModelPricing(): ModelPricingCatalog {
  return getReferenceModelPricing({ providers: displayProviders?.() });
}

let lastBroadcastTable: string | null = null;
let followUpScheduled = false;

function publishReferenceModelPricing(pricing: ModelPricingCatalog, table: string): void {
  lastBroadcastTable = table;
  notifyUsagePricingChanged();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(REFERENCE_MODEL_PRICING_CHANGED_CHANNEL, pricing);
    } catch {
    }
  }
}

export function broadcastReferenceModelPricing(): void {
  const pricing = getDisplayReferenceModelPricing();
  publishReferenceModelPricing(pricing, JSON.stringify(pricing));
}

export function followReferenceModelPricingAfterProviderChange(): void {
  if (followUpScheduled) return;
  followUpScheduled = true;
  setImmediate(() => {
    followUpScheduled = false;
    try {
      const pricing = getDisplayReferenceModelPricing();
      const table = JSON.stringify(pricing);
      if (table === lastBroadcastTable) return;
      publishReferenceModelPricing(pricing, table);
    } catch (error) {
      log.warn('reference price follow-up failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
