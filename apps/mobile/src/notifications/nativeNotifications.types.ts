export type NativeNotificationsApi = Pick<
  typeof import('expo-notifications'),
  | 'setNotificationHandler'
  | 'addNotificationReceivedListener'
  | 'setBadgeCountAsync'
  | 'dismissAllNotificationsAsync'
  | 'getPresentedNotificationsAsync'
  | 'dismissNotificationAsync'
  | 'getPermissionsAsync'
  | 'requestPermissionsAsync'
  | 'getDevicePushTokenAsync'
  | 'addPushTokenListener'
  | 'addNotificationResponseReceivedListener'
  | 'getLastNotificationResponseAsync'
  | 'clearLastNotificationResponseAsync'
  | 'setNotificationCategoryAsync'
  | 'scheduleNotificationAsync'
> & {
  getFreshDevicePushTokenAsync?: typeof import('expo-notifications').getDevicePushTokenAsync;
};
