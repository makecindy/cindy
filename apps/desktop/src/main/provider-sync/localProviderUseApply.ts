import type { ProviderUseChoice } from '@cindy/model-providers/provider-use';
import { setProviderDisabled } from '../maker-host/model-disable-store.js';
import { setProviderRunLocation } from '../maker-host/provider-run-location-store.js';
import { setPluginEngineSuspended } from '../maker-ipc/pluginEnginesIpc.js';
import type { LocalProviderFact } from './localProviderFacts.js';

export type ProviderAvailabilityGuard = (providerId: string, work: () => Promise<void>) => Promise<void>;

export async function applyProviderUseLocally(
  fact: LocalProviderFact,
  choice: ProviderUseChoice,
  guard: ProviderAvailabilityGuard,
): Promise<void> {
  const off = choice.mode === 'off';
  const location = choice.mode === 'via' && choice.via?.[0] ? choice.via[0] : null;
  if ((fact.use.mode === 'off') !== off) {
    await guard(fact.localId, async () => {
      if (fact.kind === 'plugin-engine') await setPluginEngineSuspended(fact.localId, off);
      else setProviderDisabled(fact.localId, off);
    });
  }
  setProviderRunLocation(fact.localId, location);
}
