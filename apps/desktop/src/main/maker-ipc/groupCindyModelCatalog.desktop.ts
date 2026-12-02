import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { getMakerIfReady } from '../maker-host/index.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../maker-host/model-visibility-mirror.js';
import { readProviderGroup } from '../provider-group/store.js';
import { readLocalPoolModelBilling } from '../subscription-accounts/runtime.js';
import { getGatewayModelPricing } from '../usage/modelPricing.js';
import { getReferenceModelPricing } from '../usage/referenceModelPricingCore.js';
import { groupCindyModelCatalog, groupCindyProviderBilling, type GroupCindyProbe } from './groupCindyModelCatalog.js';

export async function readDesktopGroupCindyCatalog(probe?: GroupCindyProbe) {
  await waitForModelVisibilityMirror();
  const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
  let wallet: Promise<'included' | 'credits' | null> | undefined;
  return groupCindyModelCatalog({
    probe, providers, agents: getMakerIfReady()?.listAvailableAgents() ?? [], enabled: getModelVisibilityOverride,
    gateway: await getGatewayModelPricing(), reference: getReferenceModelPricing({ providers }),
    async billing(provider, agent, model) {
      if (readProviderGroup(provider.id)) return null; // A provider group can assign work to another computer.
      if (provider.id === 'xd') {
        wallet ??= import('../quota-overview/service.js').then(({ getQuotaOverviewService }) => getQuotaOverviewService().gatewayModelBilling());
        return wallet;
      }
      try { return await readLocalPoolModelBilling(provider.id, model, agent) ?? groupCindyProviderBilling(provider); }
      catch { return null; } // The local account picker refused this model.
    },
  });
}
