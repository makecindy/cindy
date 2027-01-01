import { requireOptionalNativeModule } from 'expo-modules-core';

export default requireOptionalNativeModule<{
  retire(recipientId: string, ids: string[]): Promise<void>;
  setAvatarOwner?(owner: string): void;
  cacheAvatar?(owner: string, key: string, uri: string): void;
}>('CindyNotificationState');
