import { createContext, useContext } from 'react';

type ElectronAPI = Window['electronAPI'];
type Maker = ElectronAPI['maker'];

/**
 * The calls the providers page makes, in the local preload shapes. Listing them here is the
 * contract another device has to answer before its settings can use this page.
 */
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
  /** Opens on the computer showing the page. */
  openExternal: ElectronAPI['openExternal'];
  openPath: ElectronAPI['openPath'];
  openChatGPTApp: ElectronAPI['openChatGPTApp'];
}

// Resolved at call time, as the page's direct calls were: tests and preload swap these objects.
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

/**
 * The page's calls, for the parts that only call. Kept apart from the page's subscriptions so
 * these parts import nothing more than before. Defaults to this computer.
 */
export const ProvidersPageApiContext = createContext<ProvidersPageApi>(localProvidersPageApi);

export function useProvidersPageApi(): ProvidersPageApi {
  return useContext(ProvidersPageApiContext);
}
