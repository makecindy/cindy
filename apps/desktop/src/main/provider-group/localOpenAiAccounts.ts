import { safeStorage } from 'electron';
import { resolveSavedProbeSpec, runProviderProbe } from '../maker-host/provider-diagnostics.js';
import {
  fetchProviderModels, invalidateOpenAiModelList, openAiModelsRequestKey, recentOpenAiModelList,
} from '../maker-host/provider-model-fetch.js';
import { createLocalOpenAiAccounts } from './localOpenAiAccountsCore.js';

export { isOpenAiGroupApiModel, selectOpenAiGroupProbe } from './openAiAccountProjection.js';

const accounts = createLocalOpenAiAccounts({
  sealer: {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: value => safeStorage.encryptString(value),
    decryptString: sealed => safeStorage.decryptString(sealed),
  },
  diagnostics: {
    resolveSavedProbeSpec: (...args) => resolveSavedProbeSpec(...args),
    runProviderProbe: (...args) => runProviderProbe(...args),
  },
  models: {
    fetchProviderModels: (...args) => fetchProviderModels(...args),
    invalidateOpenAiModelList: (...args) => invalidateOpenAiModelList(...args),
    openAiModelsRequestKey: (...args) => openAiModelsRequestKey(...args),
    recentOpenAiModelList: (...args) => recentOpenAiModelList(...args),
  },
});

export const {
  setOpenAiGroupAccountChangedListener,
  isOpenAiGroupAccountUnavailable,
  isOpenAiGroupApiAccount,
  openAiGroupAccountResult,
  localOpenAiKeyChecks,
  hasOpenAiGroupApiModel,
  isLocalOpenAiGroupAccountUsable,
  captureOpenAiGroupApiResponse,
  settleOpenAiGroupAccountHealth,
  captureOpenAiGroupDirectRecovery,
  testOpenAiGroupApiAccount,
} = accounts;
