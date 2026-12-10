import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

interface NativeInstallSource {
  installerPackageName?: () => string | null;
}

const native = Platform.OS === 'android'
  ? requireOptionalNativeModule<NativeInstallSource>('CindyAppInstaller') : null;

export function isGooglePlayInstallation(): boolean {
  try {
    return native?.installerPackageName?.() === 'com.android.vending';
  } catch {
    return false;
  }
}
