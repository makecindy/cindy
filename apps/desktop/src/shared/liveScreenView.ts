import type { RemoteDesktopLeaseScreen } from '@cindy/device-link';

export const LIVE_SCREEN_RELAY = {
  HOST: 'live-screen-relay:host',
  START: 'live-screen-relay:start',
  STOP: 'live-screen-relay:stop',
  INPUT: 'live-screen-relay:input',
  KEYFRAME: 'live-screen-relay:keyframe',
  RETRY: 'live-screen-relay:retry',
  STATE: 'live-screen-relay:state',
  FRAME: 'live-screen-relay:frame',
} as const;

export type LiveScreenRelayStatus = 'connecting' | 'live' | 'reconnecting' | 'ended';

export interface LiveScreenRelayState {
  status: LiveScreenRelayStatus;
  error?: string;
  screen?: RemoteDesktopLeaseScreen;
  width?: number;
  height?: number;
}

export interface LiveScreenRelayStart {
  relayId: string;
  deviceId: string;
  screen: { plugin: string; id: string; pluginIdentity?: string };
}

export interface LiveScreenRelayBridge {
  host(): Promise<void>;
  onStart(listener: (payload: LiveScreenRelayStart) => void): () => void;
  onStop(listener: (payload: { relayId: string }) => void): () => void;
  onInput(listener: (payload: { relayId: string; events: unknown[] }) => void): () => void;
  onKeyframe(listener: (payload: { relayId: string }) => void): () => void;
  onRetry(listener: (payload: { relayId: string }) => void): () => void;
  state(relayId: string, state: LiveScreenRelayState): void;
  frame(relayId: string, kind: number, bytes: Uint8Array): void;
}

export type LiveScreenViewMessage =
  | { type: 'state'; state: LiveScreenRelayStatus; error?: string }
  | ({ type: 'device' } & Omit<RemoteDesktopLeaseScreen, 'plugin'>)
  | { type: 'screen'; width: number; height: number };
