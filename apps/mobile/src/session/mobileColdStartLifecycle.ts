import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  activateDeviceDirectoryScope,
  clearDeviceDirectoryAccount,
  clearDeviceDirectoryCache,
  flushDeviceDirectoryCache,
  installDeviceDirectoryStorage,
} from '@/device-link/deviceDirectoryCache';
import { clearAllDeviceModelMeta } from '@/device-link/deviceModelMetaCache';
import { clearAllDeviceProviders } from '@/device-link/deviceProvidersCache';
import { clearAllProviderShareCatalogs } from '@/device-link/providerShareCatalogCache';
import '@/device-link/selfHostedRelay';
import { getActiveSelfHostedRelay, subscribeSelfHostedRelayRoute, waitForSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { resetAgentCapabilitiesCache } from './agentCapabilitiesCache';
import { clearHostModelGroupsCache } from './hostModelGroups';
import {
  clearMobileModelPreferencesMemory,
  hydrateMobileModelPreferences,
} from './mobileModelPreferences';
import {
  activateModelQuotaScope,
  clearModelQuotaAccount,
  flushModelQuotaCache,
  installModelQuotaStorage,
} from './mobileModelQuotaCache';
import { clearNewSessionHostDefaults } from './newSessionHostDefaultsCache';
import { clearPluginEngineCache } from './pluginEngines';
import {
  activateAutomationsCacheScope,
  clearAutomationsCacheAccount,
  clearAutomationsMemoryCache,
  flushAutomationsCache,
  installAutomationsCacheStorage,
} from '@/scheduler/automationsCacheStore';
import {
  activateRegisteredProjectsScope,
  clearRegisteredProjectsAccount,
  clearRegisteredProjectsCache,
  flushRegisteredProjectsCache,
  installRegisteredProjectsStorage,
} from './registeredProjectsCache';
import { clearRemoteMobileFavoritesCache } from './useRemoteMobileFavorites';
import { clearSessionProviderGroupCache } from './useSessionProviderGroup';
import { clearWorktreeRepoCache } from './worktreeRepoCache';
import {
  clearPersistedUsageWidgetFallback,
  hydrateUsageWidgetFallbackStore,
  installUsageWidgetFallbackStorage,
} from '@/widgets/usageWidgetSync';
import { activateColdStartScope, clearColdStartAccount, coldStartRelayKey, getColdStartScope, flushColdStartCache, installColdStartStorage } from './mobileColdStartCache';
import {
  clearMessageReadingPositions,
  clearPersistedMessageReadingPositions,
  flushMessageReadingPositions,
  hydrateMessageReadingPositions,
  installMessageReadingPositionStorage,
} from './messageReadingPosition';
import { flushBotGroupDraftWrites } from './botGroupDraftStore';
import { cancelColdStartRestore } from './mobileSessionResume';
import { installIncomingShareStartupAccountGuard } from './incomingShareStartupGuard';

installColdStartStorage(AsyncStorage);
installModelQuotaStorage(AsyncStorage);
installDeviceDirectoryStorage(AsyncStorage);
installRegisteredProjectsStorage(AsyncStorage);
installAutomationsCacheStorage(AsyncStorage);
installUsageWidgetFallbackStorage(AsyncStorage);
installMessageReadingPositionStorage(AsyncStorage);
installIncomingShareStartupAccountGuard();
let previousAccount = '';
let generation = 0;
function sync() {
  const mine = ++generation;
  const accountKey = getMobileAuthOwner().accountKey;
  const accountChanged = previousAccount !== accountKey;
  if (previousAccount && (accountChanged || getColdStartScope())) {
    cancelColdStartRestore();
    if (accountChanged) {
      void clearColdStartAccount(previousAccount);
      void clearModelQuotaAccount(previousAccount);
      void clearDeviceDirectoryAccount(previousAccount);
      void clearRegisteredProjectsAccount(previousAccount);
      void clearAutomationsCacheAccount(previousAccount);
      void clearPersistedUsageWidgetFallback();
      void clearPersistedMessageReadingPositions(previousAccount);
      clearMessageReadingPositions();
    }
    activateColdStartScope('', '');
    void activateModelQuotaScope('', '');
    void activateDeviceDirectoryScope('', '');
    void activateRegisteredProjectsScope('', '');
    void activateAutomationsCacheScope('', '');
    clearDeviceDirectoryCache();
    clearRegisteredProjectsCache();
    clearAutomationsMemoryCache();
    clearWorktreeRepoCache();
    clearAllDeviceProviders();
    clearAllProviderShareCatalogs();
    clearAllDeviceModelMeta();
    resetAgentCapabilitiesCache();
    clearNewSessionHostDefaults();
    clearHostModelGroupsCache();
    clearPluginEngineCache();
    clearRemoteMobileFavoritesCache();
    clearMobileModelPreferencesMemory();
    clearSessionProviderGroupCache();
  }
  previousAccount = accountKey;
  if (accountKey && accountChanged) void hydrateMessageReadingPositions(accountKey);
  void waitForSelfHostedRelayRoute().then(() => {
    if (generation !== mine) return;
    const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
    if (accountKey) void hydrateMobileModelPreferences(accountKey);
    void activateModelQuotaScope(accountKey, relayKey);
    void activateDeviceDirectoryScope(accountKey, relayKey);
    void activateRegisteredProjectsScope(accountKey, relayKey);
    void activateAutomationsCacheScope(accountKey, relayKey);
    void hydrateUsageWidgetFallbackStore();
    return activateColdStartScope(accountKey, relayKey);
  });
}
subscribeMobileAuthOwner(() => {
  clearAllProviderShareCatalogs();
  clearAllDeviceModelMeta();
  sync();
});
subscribeSelfHostedRelayRoute(() => {
  clearAllProviderShareCatalogs();
  clearAllDeviceModelMeta();
  sync();
});
sync();
AppState.addEventListener('change', state => {
  if (state !== 'active') {
    void flushColdStartCache();
    void flushModelQuotaCache();
    void flushDeviceDirectoryCache();
    void flushRegisteredProjectsCache();
    void flushAutomationsCache();
    void flushMessageReadingPositions();
    void flushBotGroupDraftWrites();
  }
});
