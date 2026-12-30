import { DevSettings } from 'react-native';
import { clearPersistedDeviceDirectoryCache } from '@/device-link/deviceDirectoryCache';
import { clearPersistedAutomationsCache } from '@/scheduler/automationsCacheStore';
import { clearFileBrowserCache } from '@/session/fileBrowserCache';
import { clearCachedHomeListSnapshot } from '@/session/mobileHomeListCache';
import { clearMobileModelQuotaCache } from '@/session/mobileModelQuotaCache';
import { clearHomeSessionPrCache } from '@/session/homeSessionPrStore';
import { clearPluginResultCardCache } from '@/session/pluginResultCardCache';
import { clearCloudComputerEntryCache } from '@/device-link/cloudComputerEntry';
import { clearCachedSessionMessages } from '@/session/mobileSessionMessageCache';
import { clearPersistedRegisteredProjectsCache } from '@/session/registeredProjectsCache';
import { clearWorktreeRepoCache } from '@/session/worktreeRepoCache';

let registered = false;

export function registerDevCacheMenu(): void {
  if (!__DEV__) return;
  if (registered) return;
  registered = true;
  DevSettings.addMenuItem('🧹 Clear session caches & reload', () => {
    void (async () => {
      try {
        await clearCachedSessionMessages();
        await clearCachedHomeListSnapshot();
        await clearHomeSessionPrCache();
        await clearPluginResultCardCache();
        await clearFileBrowserCache().catch(() => undefined);
        await clearPersistedDeviceDirectoryCache().catch(() => undefined);
        await clearPersistedAutomationsCache().catch(() => undefined);
        await clearMobileModelQuotaCache().catch(() => undefined);
        await clearPersistedRegisteredProjectsCache().catch(() => undefined);
        clearWorktreeRepoCache();
        await clearCloudComputerEntryCache();
        DevSettings.reload();
      } catch (error) {
        console.error('[dev-cache-menu] clear caches failed:', error);
      }
    })();
  });
}
