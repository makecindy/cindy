import { app } from 'electron';
import path from 'node:path';

import type { NativeSubscriptionAccount } from '@cindy/maker-core';
import { setAnthropicDiscoveredModels } from '../active-catalog.js';
import { hasClaudeNativeLogin } from '../claude-native-auth.js';
import {
  hasConnectedSubscriptionPool,
  refreshSubscriptionPoolClaudeModels,
  resetDefaultSubscriptionClaudeDiscovery,
  setSubscriptionPoolClaudeModelProbe,
} from '../../subscription-accounts/runtime.js';
import { readPool } from '../../subscription-accounts/store.js';
import {
  createAnthropicModelDiscovery,
  isDegenerateModelListShrink,
  mapAnthropicSdkModels,
  type SdkMappedModel,
} from './anthropicDiscoveryCore.js';

export { isDegenerateModelListShrink, mapAnthropicSdkModels, type SdkMappedModel };

const desktopDiscovery = createAnthropicModelDiscovery({
  cacheFilePath: () => path.join(app.getPath('userData'), 'model-discovery', 'anthropic-models.json'),
  hasConnectedClaudeAccount: () => hasClaudeNativeLogin() || hasConnectedSubscriptionPool('anthropic'),
  hasConnectedSubscriptionPool: () => hasConnectedSubscriptionPool('anthropic'),
  hasSubscriptionPool: () => Boolean(readPool('anthropic')),
  refreshSubscriptionPoolModels: (force) => refreshSubscriptionPoolClaudeModels(force),
  resetDefaultSubscriptionDiscovery: (authenticated) => resetDefaultSubscriptionClaudeDiscovery(authenticated),
  setSubscriptionPoolProbe: (probe) => setSubscriptionPoolClaudeModelProbe(probe),
  applyDiscoveredModels: (models) => setAnthropicDiscoveredModels(models),
});

export async function loadAnthropicModelsFromDiskCache(): Promise<void> {
  await desktopDiscovery.loadFromDiskCache();
}

export function noteAnthropicSdkSupportedModels(raw: unknown, generation?: number): void {
  desktopDiscovery.noteSupportedModels(raw, generation);
}

type AnthropicModelProbe = (onModels: (models: unknown[]) => void, account?: NativeSubscriptionAccount) => Promise<boolean>;

export function setAnthropicModelProbe(probe: AnthropicModelProbe | null): void {
  desktopDiscovery.setModelProbe(probe);
}

export function refreshAnthropicModelsFromProbe(): Promise<boolean> {
  return desktopDiscovery.refreshFromProbe();
}

export function hasAnthropicDiscoveredModels(): boolean {
  return desktopDiscovery.hasDiscoveredModels();
}

export function syncAnthropicModelsWithClaudeLogin(status: { loggedIn: boolean; email?: string }): void {
  desktopDiscovery.syncWithLogin(status);
}

export function requestAnthropicModelProbe(): void {
  desktopDiscovery.requestProbe();
}

export function clearAnthropicDiscoveredModels(): Promise<void> {
  return desktopDiscovery.clear(true);
}

export function waitForAnthropicDiscoveryIdleForTest(): Promise<void> {
  return desktopDiscovery.waitForIdleForTest();
}

export function resetAnthropicDiscoveryForTest(): void {
  desktopDiscovery.resetForTest();
}
