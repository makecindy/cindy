import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearAllDeviceProviders } from '@/device-link/deviceProvidersCache';
import '@/device-link/selfHostedRelay';
import { getActiveSelfHostedRelay, subscribeSelfHostedRelayRoute, waitForSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { resetAgentCapabilitiesCache } from './agentCapabilitiesCache';
import { clearNewSessionHostDefaults } from './newSessionHostDefaultsCache';
import { activateColdStartScope, clearColdStartAccount, coldStartRelayKey, getColdStartScope, flushColdStartCache, installColdStartStorage } from './mobileColdStartCache';
import { cancelColdStartRestore } from './mobileSessionResume';

installColdStartStorage(AsyncStorage);
let previousAccount = '';
let generation = 0;
function sync() {
  const mine = ++generation;
  const accountKey = getMobileAuthOwner().accountKey;
  if (previousAccount && (previousAccount !== accountKey || getColdStartScope())) {
    cancelColdStartRestore();
    if (previousAccount !== accountKey) void clearColdStartAccount(previousAccount);
    activateColdStartScope('', '');
    clearAllDeviceProviders();
    resetAgentCapabilitiesCache();
    clearNewSessionHostDefaults();
  }
  previousAccount = accountKey;
  // The relay owner listener starts its native storage read synchronously. Sample
  // the resolved route, including when it changed while this continuation waited.
  void waitForSelfHostedRelayRoute().then(() => {
    if (generation === mine) return activateColdStartScope(accountKey, coldStartRelayKey(getActiveSelfHostedRelay()));
  });
}
subscribeMobileAuthOwner(sync);
subscribeSelfHostedRelayRoute(sync);
sync();
AppState.addEventListener('change', state => {
  if (state !== 'active') void flushColdStartCache();
});
