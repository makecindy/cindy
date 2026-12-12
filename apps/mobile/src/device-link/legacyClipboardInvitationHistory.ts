import AsyncStorage from '@react-native-async-storage/async-storage';

const PREFIX = 'cindy.mobile.shared-task.clipboard-history.v1.';

export async function removeLegacyClipboardInvitationHistory(): Promise<void> {
  try {
    const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(PREFIX));
    if (keys.length) await AsyncStorage.multiRemove(keys);
  } catch {
  }
}
