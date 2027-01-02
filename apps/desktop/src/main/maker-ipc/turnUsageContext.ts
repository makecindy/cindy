import '../maker-host/subscription-account-auth.js';
import { isOpenAiSubscriptionProviderId } from '../maker-host/codex-account-auth.desktop.js';
import { readRemoteVisibleProviders } from '../remote-agent/controller/deviceCatalog.desktop.js';
import { bindTurnUsagePorts } from './turnUsagePorts.js';

bindTurnUsagePorts({
  isOpenAiSubscriptionProviderId: (...args) => isOpenAiSubscriptionProviderId(...args),
  loadDeviceProviders: deviceId => readRemoteVisibleProviders(deviceId),
});

export * from './turnUsageContextCore.js';
