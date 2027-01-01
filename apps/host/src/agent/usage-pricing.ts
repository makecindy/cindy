import { createAccountCurrencyStore } from '../../../desktop/src/main/usage/accountCurrencyStoreCore.ts';
import {
  createModelPricing,
  MODEL_PRICING_CHANGED_CHANNEL,
  type ModelPricingMap,
} from '../../../desktop/src/main/usage/modelPricingCore.ts';
import { getReferenceModelPricing } from '../../../desktop/src/main/usage/referenceModelPricingCore.ts';
import { resolveOwnerScopedSecretStorageKey } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.ts';
import { explicitPorts } from './explicit-ports.ts';

export function createHostUsagePricing(options: {
  profileDir: string;
  modelAccessApiBaseUrl(): string | undefined;
  onModelPricingChanged?(pricing: ModelPricingMap | null): void;
  onLedgerCurrencyChanged(): void;
}) {
  const app = { getPath: () => options.profileDir };
  const currency = createAccountCurrencyStore(explicitPorts<Parameters<typeof createAccountCurrencyStore>[0]>({ app }));
  const syntheticWindows = options.onModelPricingChanged
    ? [{
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => {
            if (channel === MODEL_PRICING_CHANGED_CHANNEL) {
              options.onModelPricingChanged!(payload as ModelPricingMap | null);
            }
          },
        },
      }]
    : [];
  const pricing = createModelPricing(explicitPorts<Parameters<typeof createModelPricing>[0]>({
    app,
    BrowserWindow: { getAllWindows: () => syntheticWindows },
    getClientEndpoint: () => {
      const baseUrl = options.modelAccessApiBaseUrl();
      if (!baseUrl) throw new Error('Model access endpoint is unavailable');
      return baseUrl;
    },
    resolveOwnerScopedSecretStorageKey,
    hydrateAccountCurrency: (...args) => currency.hydrateAccountCurrency(...args),
    noteActiveAccount: (...args) => currency.noteActiveAccount(...args),
    rememberAccountCurrency: (...args) => currency.rememberAccountCurrency(...args),
    onLedgerCurrencyChanged: () => options.onLedgerCurrencyChanged(),
  }));
  return {
    ...pricing,
    open() {
      currency.open();
      pricing.open();
    },
    async drain() {
      await Promise.all([pricing.drain(), currency.drain()]);
      await currency.drain();
    },
    readReferenceModelPricing: (opts?: Parameters<typeof getReferenceModelPricing>[0]) =>
      getReferenceModelPricing(opts),
  };
}

export type HostUsagePricing = ReturnType<typeof createHostUsagePricing>;
