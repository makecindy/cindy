import { requireOptionalNativeModule } from 'expo-modules-core';

type ShareModule = { shareFiles?(files: string[]): Promise<void> };

export function nativeFileShare() {
  return requireOptionalNativeModule<ShareModule>('CindyIncomingShare')?.shareFiles;
}
