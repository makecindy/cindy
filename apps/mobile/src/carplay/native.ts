import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

export type Connection = { connected: boolean; active: boolean };
export type NativeCarPlay = {
  enabled: boolean;
  prepareConnectionCredentials(): Promise<boolean>;
  bootStatus(reason: string): Promise<void>;
  addListener(event: 'protectedData', callback: () => void): { remove(): void };
  markReady(): Promise<void>;
  getConnection(): Promise<Connection>;
  microphoneGranted(): Promise<boolean>;
  attach(scope: string): Promise<void>;
  detach(scope: string): Promise<void>;
  configure(scope: string, rows: { id: string; name: string }[], selected: string, reason: string): Promise<void>;
  update(scope: string, state: string): Promise<void>;
  addListener(event: 'connection', callback: (value: Connection) => void): { remove(): void };
  addListener(event: 'command', callback: (value: { scope: string; action: string }) => void): { remove(): void };
};
export const native = Platform.OS === 'ios' ? requireOptionalNativeModule<NativeCarPlay>('CindyCarPlay') : null;
