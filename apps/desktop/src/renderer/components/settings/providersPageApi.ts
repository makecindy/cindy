import { createContext, useContext } from 'react';

type ElectronAPI = Window['electronAPI'];
type Maker = ElectronAPI['maker'];

export interface ProvidersPageApi {
  maker: Pick<
    Maker,
    | 'auth'
    | 'listProviders'
    | 'listProviderPresets'
    | 'fetchProviderModels'
    | 'setProviderPresentation'
    | 'setProviderOrder'
    | 'setProviderRemoteAccess'
    | 'setModelDisable'
    | 'setPluginEnginePrefs'
    | 'setBailianQuotaConnection'
    | 'onBailianQuotaChanged'
    | 'setQianfanQuotaConnection'
    | 'refreshBuiltinProviderModels'
    | 'rediscoverModels'
    | 'requestProviderModelsAutoRefresh'
    | 'scanLocalCli'
    | 'disconnectCustomProvider'
    | 'claudeOAuthLogin'
    | 'claudeOAuthCancel'
    | 'claudeOAuthLogout'
    | 'xaiOAuthLogin'
    | 'xaiOAuthCancel'
    | 'xaiOAuthLogout'
    | 'providerOAuthLogin'
    | 'providerOAuthLogout'
    | 'onProviderOAuthProgress'
    | 'onProvidersChanged'
    | 'importProviderFile'
    | 'previewProviderImport'
    | 'confirmProviderImport'
    | 'cancelProviderImport'
    | 'scanLocalProviderImports'
    | 'editLocalProviderImport'
    | 'llamaCppStatus'
    | 'llamaCppDownload'
    | 'llamaCppCancel'
    | 'llamaCppInstall'
    | 'llamaCppFiles'
    | 'llamaCppStart'
    | 'llamaCppStop'
    | 'setProviderRunLocation'
    | 'localModelStatus'
    | 'onLocalModelStatus'
    | 'localModelList'
    | 'localModelStart'
    | 'localModelPull'
    | 'localModelAbort'
    | 'localModelDiscardPaused'
    | 'onLocalModelPullProgress'
  >;
  modelAccess: ElectronAPI['modelAccess'];
  modelGroups: Pick<ElectronAPI['modelGroups'], 'resolve' | 'decisions'>;
  subscriptionAccounts: ElectronAPI['subscriptionAccounts'];
  providerGroup: ElectronAPI['providerGroup'];
  builtinApiKeyStore: ElectronAPI['builtinApiKeyStore'];
  builtinApiKeyRemove: ElectronAPI['builtinApiKeyRemove'];
  openExternal: ElectronAPI['openExternal'];
  openPath: ElectronAPI['openPath'];
  openChatGPTApp: ElectronAPI['openChatGPTApp'];
}

export const localProvidersPageApi = {
  get maker() { return window.electronAPI?.maker; },
  get modelAccess() { return window.electronAPI?.modelAccess; },
  get modelGroups() { return window.electronAPI?.modelGroups; },
  get subscriptionAccounts() { return window.electronAPI?.subscriptionAccounts; },
  get providerGroup() { return window.electronAPI?.providerGroup; },
  get builtinApiKeyStore() { return window.electronAPI?.builtinApiKeyStore; },
  get builtinApiKeyRemove() { return window.electronAPI?.builtinApiKeyRemove; },
  get openExternal() { return window.electronAPI?.openExternal; },
  get openPath() { return window.electronAPI?.openPath; },
  get openChatGPTApp() { return window.electronAPI?.openChatGPTApp; },
} as ProvidersPageApi;

export const ProvidersPageApiContext = createContext<ProvidersPageApi>(localProvidersPageApi);

export function useProvidersPageApi(): ProvidersPageApi {
  return useContext(ProvidersPageApiContext);
}
