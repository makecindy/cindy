import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

export interface PhoneControl {
  available: boolean;
  isEnabled(): boolean;
  settings(): void;
  cancel(id: string): void;
  perform(id: string, operation: string, app: string, target: string, value: string): Promise<string>;
  calendar(start: number, end: number, title: string): boolean;
}

export const control = Platform.OS === 'android' ? requireOptionalNativeModule<PhoneControl>('CindyPhoneTools') : null;
