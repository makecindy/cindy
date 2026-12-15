import { DevSettings } from 'react-native';
import { clearCachedHomeListSnapshot } from '@/session/mobileHomeListCache';
import { clearHomeSessionPrCache } from '@/session/homeSessionPrStore';
import { clearPluginResultCardCache } from '@/session/pluginResultCardCache';
import { clearCloudComputerEntryCache } from '@/device-link/cloudComputerEntry';
import { clearCachedSessionMessages } from '@/session/mobileSessionMessageCache';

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
        await clearCloudComputerEntryCache();
        DevSettings.reload();
      } catch (error) {
        console.error('[dev-cache-menu] clear caches failed:', error);
      }
    })();
  });
}
