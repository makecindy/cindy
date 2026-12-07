import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearAllDeviceModelMeta } from '@/device-link/deviceModelMetaCache';
import { clearAllDeviceProviders } from '@/device-link/deviceProvidersCache';
import { clearAllProviderShareCatalogs } from '@/device-link/providerShareCatalogCache';
import '@/device-link/selfHostedRelay';
import { getActiveSelfHostedRelay, subscribeSelfHostedRelayRoute, waitForSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { resetAgentCapabilitiesCache } from './agentCapabilitiesCache';
import { clearNewSessionHostDefaults } from './newSessionHostDefaultsCache';
import { activateColdStartScope, clearColdStartAccount, coldStartRelayKey, getColdStartScope, flushColdStartCache, installColdStartStorage } from './mobileColdStartCache';
import {
  clearMessageReadingPositions,
  clearPersistedMessageReadingPositions,
  flushMessageReadingPositions,
  hydrateMessageReadingPositions,
  installMessageReadingPositionStorage,
} from './messageReadingPosition';
import { cancelColdStartRestore } from './mobileSessionResume';

installColdStartStorage(AsyncStorage);
installMessageReadingPositionStorage(AsyncStorage);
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
      void clearPersistedMessageReadingPositions(previousAccount);
      clearMessageReadingPositions();
    }
    activateColdStartScope('', '');
    clearAllDeviceProviders();
    clearAllProviderShareCatalogs();
    clearAllDeviceModelMeta();
    resetAgentCapabilitiesCache();
    clearNewSessionHostDefaults();
  }
  previousAccount = accountKey;
  if (accountKey && accountChanged) void hydrateMessageReadingPositions(accountKey);
  // The relay owner listener starts its native storage read synchronously. Sample
  // the resolved route, including when it changed while this continuation waited.
  void waitForSelfHostedRelayRoute().then(() => {
    if (generation === mine) return activateColdStartScope(accountKey, coldStartRelayKey(getActiveSelfHostedRelay()));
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
    void flushMessageReadingPositions();
  }
});
