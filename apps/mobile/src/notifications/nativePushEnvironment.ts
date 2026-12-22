import { requireOptionalNativeModule } from 'expo-modules-core';

export async function readIosPushEnvironment(): Promise<string | null> {
  const native = requireOptionalNativeModule<{
    getPushNotificationServiceEnvironmentAsync(): Promise<string | null>;
    getApplicationReleaseTypeAsync?(): Promise<number>;
  }>('ExpoApplication');
  if (typeof native?.getPushNotificationServiceEnvironmentAsync !== 'function') {
    throw new Error('The installed app cannot read its APNs signing environment');
  }
  const environment = await native.getPushNotificationServiceEnvironmentAsync();
  if (environment === null && await native.getApplicationReleaseTypeAsync?.() === 5) return 'production';
  return environment;
}
