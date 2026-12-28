import { acpHarnessKeyFromProviderId } from '@cindy/maker-core';
import { pluginEngineHostProviderIdFromProviderId } from '../../shared/pluginEngines.js';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { getBaseOfficialCatalog } from '../maker-host/active-catalog.js';
import { getCachedPluginHarnessModels } from '../maker-host/pluginEngineModelCache.js';
import { OTHER_PLUGIN } from './dimensions.js';
import { publicModelFamilyHint } from './ledger.js';

export function pluginTokenAttribution(providerId: string | null, model: string) {
  const key = acpHarnessKeyFromProviderId(providerId);
  const engine = key ? getPluginHarnessRegistry().list().find(item => item.key === key) : undefined;
  const harness = engine?.publicUsageSource ?? OTHER_PLUGIN;
  const models = engine?.models ?? (engine ? getCachedPluginHarnessModels(engine.key) : []);
  const group = models.find(item => item.id === model)?.group;
  const modelFamily = group ? publicModelFamilyHint(group, getBaseOfficialCatalog()) : undefined;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  if (hostProviderId === 'xd') {
    return { harness, provider: 'xd', billingSource: 'cindy-ai', modelFamily };
  }
  return { harness, provider: harness, billingSource: 'unknown', modelFamily };
}
