import { BUILTIN_API_KEY_IPC } from '../hostIpcEntries/builtinApiKey.js';
import { CLOUD_COMPUTER_IPC } from '../hostIpcEntries/cloudComputer.js';
import { MAKER_AGENT_BINARIES_IPC } from '../hostIpcEntries/makerAgentBinaries.js';
import { MAKER_AUXILIARY_MODELS_IPC } from '../hostIpcEntries/makerAuxiliaryModels.js';
import { MAKER_BINARY_VERSION_IPC } from '../hostIpcEntries/makerBinaryVersion.js';
import { MAKER_MODEL_FAVORITES_IPC } from '../hostIpcEntries/makerModelFavorites.js';
import { MAKER_MODEL_SETTINGS_IPC } from '../hostIpcEntries/makerModelSettings.js';
import { MAKER_PROVIDER_AUTH_IPC } from '../hostIpcEntries/makerProviderAuth.js';
import { MAKER_RUNTIME_ROUTES_IPC } from '../hostIpcEntries/makerRuntimeRoutes.js';
import { MAKER_SUBSCRIPTION_ACCOUNTS_IPC } from '../hostIpcEntries/makerSubscriptionAccounts.js';
import { MAKER_SUBSCRIPTION_POOL_IPC } from '../hostIpcEntries/makerSubscriptionPool.js';
import { MODEL_ACCESS_BYOK_IPC } from '../hostIpcEntries/modelAccessByok.js';
import { MODELS_SSH_MOUNT_IPC } from '../hostIpcEntries/modelsSshMount.js';
import { PROVIDER_CATALOG_IPC } from '../hostIpcEntries/providerCatalog.js';
import { PROVIDER_CUSTOM_IPC } from '../hostIpcEntries/providerCustom.js';
import { PROVIDER_USE_IPC } from '../hostIpcEntries/providerUse.js';
import { REMOTE_SSH_IPC } from '../hostIpcEntries/remoteSsh.js';

export const families = {
  'builtin-api-key': BUILTIN_API_KEY_IPC,
  'cloud-computer': CLOUD_COMPUTER_IPC,
  'maker-agent-binaries': MAKER_AGENT_BINARIES_IPC,
  'maker-auxiliary-models': MAKER_AUXILIARY_MODELS_IPC,
  'maker-binary-version': MAKER_BINARY_VERSION_IPC,
  'maker-model-favorites': MAKER_MODEL_FAVORITES_IPC,
  'maker-model-settings': MAKER_MODEL_SETTINGS_IPC,
  'maker-provider-auth': MAKER_PROVIDER_AUTH_IPC,
  'maker-runtime-routes': MAKER_RUNTIME_ROUTES_IPC,
  'maker-subscription-accounts': MAKER_SUBSCRIPTION_ACCOUNTS_IPC,
  'maker-subscription-pool': MAKER_SUBSCRIPTION_POOL_IPC,
  'model-access-byok': MODEL_ACCESS_BYOK_IPC,
  'models-ssh-mount': MODELS_SSH_MOUNT_IPC,
  'provider-catalog': PROVIDER_CATALOG_IPC,
  'provider-custom': PROVIDER_CUSTOM_IPC,
  'provider-use': PROVIDER_USE_IPC,
  'remote-ssh': REMOTE_SSH_IPC,
};
