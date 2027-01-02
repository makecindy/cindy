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
const TOKEN_READ_TIMEOUT_MS = 8_000;
let nativeRead: Promise<void> | undefined;
function readNativeToken() {
  const read = Notifications.getDevicePushTokenAsync();
  const settled: Promise<void> = Promise.allSettled([read]).then(() => {
    if (nativeRead === settled) nativeRead = undefined;
  });
  nativeRead = settled;
  return read;
}
async function freshDeviceToken() {
  const earlierRead = nativeRead;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        await prepareChannel();
        await earlierRead;
        if (expired) throw new Error('GOOGLE_PUSH_TIMEOUT');
        return readNativeToken();
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error('GOOGLE_PUSH_TIMEOUT')); }, TOKEN_READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
let tokenRequest: ReturnType<typeof Notifications.getDevicePushTokenAsync> | undefined;
function deviceToken() {
  if (tokenRequest) return tokenRequest;
  tokenRequest = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await prepareChannel();
      const result = await Promise.race([
        readNativeToken(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('GOOGLE_PUSH_TIMEOUT')), TOKEN_READ_TIMEOUT_MS);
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
  getFreshDevicePushTokenAsync: freshDeviceToken,
};
export default nativeNotifications;
