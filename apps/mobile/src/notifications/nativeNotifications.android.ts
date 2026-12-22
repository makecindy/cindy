import * as Notifications from 'expo-notifications';
import { setAndroidPushAvailability } from './androidPushAvailability';
import type { NativeNotificationsApi } from './nativeNotifications.types';

async function prepareChannel() {
  await Notifications.setNotificationChannelAsync('chat-messages', {
    name: 'Cindy', importance: Notifications.AndroidImportance.HIGH,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
    showBadge: true,
  });
}
let tokenRequest: ReturnType<typeof Notifications.getDevicePushTokenAsync> | undefined;
function deviceToken() {
  if (tokenRequest) return tokenRequest;
  tokenRequest = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await prepareChannel();
      const result = await Promise.race([
        Notifications.getDevicePushTokenAsync(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('GOOGLE_PUSH_TIMEOUT')), 8_000);
        }),
      ]);
      return result;
    } catch (error) {
      setAndroidPushAvailability('unavailable');
      throw error;
    } finally {
      clearTimeout(timer);
      tokenRequest = undefined;
    }
  })();
  return tokenRequest;
}
const nativeNotifications: NativeNotificationsApi = {
  ...Notifications,
  requestPermissionsAsync: async options => {
    await prepareChannel();
    return Notifications.requestPermissionsAsync(options);
  },
  getDevicePushTokenAsync: deviceToken,
};
export default nativeNotifications;
