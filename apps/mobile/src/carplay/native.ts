import { Platform } from 'react-native';

export type Connection = { connected: boolean; active: boolean };
type ConnectionEvent = Connection & { scope?: string };
export type CarPlayCompanionRow = {
  id: string;
  name: string;
  avatarUri?: string;
  avatarEmoji?: string;
  avatarText?: string;
  hostName?: string;
  hostOnline?: '1' | '0';
};
export type CarPlayTranscriptEntry = {
  id: string;
  kind: 'user' | 'assistant' | 'task';
  text: string;
  handoffState?: 'sending' | 'accepted' | 'completed' | 'failed';
  failed?: '1';
  time?: string;
};
export type CarPlayTranscriptPayload = {
  liveDraft: string;
  items: CarPlayTranscriptEntry[];
};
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
  configure(scope: string, rows: CarPlayCompanionRow[], selected: string, reason: string): Promise<void>;
  update(scope: string, state: string): Promise<void>;
  setMuted?(scope: string, muted: boolean): Promise<void>;
  setTranscript?(scope: string, payload: CarPlayTranscriptPayload): Promise<void>;
  addListener(event: 'connection', callback: (value: ConnectionEvent) => void): { remove(): void };
  addListener(event: 'command', callback: (value: { scope: string; action: string }) => void): { remove(): void };
};
// Keep Expo's native runtime out of Android/Web module evaluation. Secure storage
// imports this boundary during app bootstrap, including on platforms without CarPlay.
export const native = Platform.OS === 'ios'
  ? (require('expo-modules-core') as typeof import('expo-modules-core'))
    .requireOptionalNativeModule<NativeCarPlay>('CindyCarPlay')
  : null;
