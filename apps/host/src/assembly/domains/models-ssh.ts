import { makerAgentBinariesFamily } from '../maker-agent-binaries.js';
import { makerAuxiliaryModelsFamily } from '../maker-auxiliary-models.js';
import { makerProviderAuthFamily } from '../maker-provider-auth.js';
import { makerSubscriptionPoolFamily } from '../maker-subscription-pool.js';
import { modelAccessByokFamily } from '../model-access-byok.js';
import { modelsSshMountFamily } from '../models-ssh-mount.js';
import { providerCatalogFamily } from '../provider-catalog.js';
import { providerCustomFamily } from '../provider-custom.js';
import { providerUseFamily } from '../provider-use.js';
import { remoteSshAssembly } from '../remote-ssh.js';

export const families = [
  makerAgentBinariesFamily,
  makerAuxiliaryModelsFamily,
  makerProviderAuthFamily,
  makerSubscriptionPoolFamily,
  modelAccessByokFamily,
  modelsSshMountFamily,
  providerCatalogFamily,
  providerCustomFamily,
  providerUseFamily,
  remoteSshAssembly,
] as const;
