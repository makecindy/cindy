import { Platform } from 'react-native';

export type WatchReachabilityStatus = {
  supported: boolean;
  paired: boolean;
  watchAppInstalled: boolean;
  reachable: boolean;
  activationState: 'notActivated' | 'inactive' | 'activated';
};

export type NativeWatchVoice = {
  readonly supported: boolean;
  activate(): Promise<WatchReachabilityStatus>;
  getStatus(): Promise<WatchReachabilityStatus>;
  sendEvent(payload: Record<string, unknown>): Promise<boolean>;
  updateApplicationContext(payload: Record<string, unknown>): Promise<boolean>;
  /**
   * Optional queued WatchConnectivity user-info transfer for guaranteed delivery
   * (e.g. standalone auth sync & logout revocation even when Watch is momentarily unreachable).
   * Optional so older V1 iOS binaries lacking this method degrade cleanly to `sendEvent`.
   */
  transferUserInfo?(payload: Record<string, unknown>): Promise<boolean>;
  sendAudioFrame(base64Frame: string): Promise<boolean>;
  addListener(
    event: 'reachability',
    callback: (status: WatchReachabilityStatus) => void,
  ): { remove(): void };
  addListener(
    event: 'command',
    callback: (command: Record<string, unknown>) => void,
  ): { remove(): void };
  addListener(
    event: 'audioFrame',
    callback: (event: { base64Frame: string }) => void,
  ): { remove(): void };
};

// Keep Expo's native module lookup out of Android/Web and gracefully degrade to
// null on older iOS binaries installed before CindyWatchVoice shipped.
export const native: NativeWatchVoice | null =
  Platform.OS === 'ios'
    ? (require('expo-modules-core') as typeof import('expo-modules-core')).requireOptionalNativeModule<NativeWatchVoice>(
        'CindyWatchVoice',
      )
    : null;
