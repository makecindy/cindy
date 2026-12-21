import { requireOptionalNativeModule } from 'expo-modules-core';

type ShareModule = { shareFiles?(files: string[]): Promise<void> };

// Kept apart from shareDeliveredFiles so rendering a delivery card does not load expo-file-system / expo-sharing.
export function nativeFileShare() {
  return requireOptionalNativeModule<ShareModule>('CindyIncomingShare')?.shareFiles;
}
