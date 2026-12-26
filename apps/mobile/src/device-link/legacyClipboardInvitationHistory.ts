import AsyncStorage from '@react-native-async-storage/async-storage';
import { oncePerInstall } from '@/session/oncePerInstall';

const PREFIX = 'cindy.mobile.shared-task.clipboard-history.v1.';
const SWEPT_MARKER = 'cindy.mobile.shared-task.clipboard-history.swept.v1';

export async function removeLegacyClipboardInvitationHistory(): Promise<void> {
  try {
    await oncePerInstall(AsyncStorage, SWEPT_MARKER, async () => {
      const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(PREFIX));
      if (keys.length) await AsyncStorage.multiRemove(keys);
    });
  } catch {
  }
}
