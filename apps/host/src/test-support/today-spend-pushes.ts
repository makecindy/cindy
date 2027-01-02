import { createHostUsageRecording } from '../agent/usage-recording.js';

export interface TodaySpendPush { payload: { money: { amount: number; currency: string } }; ownerStamp?: { dataOwnerId: string | null } }

export function collectTodaySpendPushes(after: (cleanup: () => void) => void, onRead: () => void = () => {}): TodaySpendPush[] {
  const pushes: TodaySpendPush[] = [];
  const usage = createHostUsageRecording({
    pricing: {
      getGatewayModelPricing: async () => { onRead(); return null; },
      getGatewayModelPricingForModel: async () => null,
      getGatewayAccountCurrency: async () => 'CNY' as const,
    },
    isOpenAiSubscriptionProviderId: () => false,
    readGatewayKey: () => null, loadDeviceProviders: async () => undefined,
    codexProxyAuthInjection: () => 'env-key',
    isProfileHeld: () => false,
    onUsagePush: (channel, payload, ownerStamp) => {
      if (channel === 'usage:today-spend-changed') pushes.push({ payload, ownerStamp } as TodaySpendPush);
    },
  });
  after(() => { onRead = () => {}; usage.close(); });
  return pushes;
}
