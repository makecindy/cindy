import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

export type HandheldVoiceKeyPhase = 'start' | 'end' | 'cancel' | 'tap';

export type HandheldDisplay = {
  id: number;
  name: string;
  width: number;
  height: number;
  density: number;
  isDefault: boolean;
  isCurrent: boolean;
  isPresentation: boolean;
};

export type HandheldNativeConfig = {
  enabled: boolean;
  voiceKeyCode: number;
  holdMs?: number;
  focusColor?: string;
};

type CindyHandheldNative = {
  observeRemoteInput?(scope: string, active: boolean): Promise<void>;
  addListener(event: 'onRemoteInput', listener: (event: {
    scope: string; keyboard?: boolean; pointer?: boolean; button?: number;
    keyboardRemoved?: boolean; pointerRemoved?: boolean;
  }) => void): EventSubscription;
  available?: boolean;
  configure(config: HandheldNativeConfig): Promise<void>;
  setCapturing(value: boolean): Promise<void>;
  setSessionControls?(config: { scope: string; sendTarget: string } | null): Promise<void>;
  getDisplays(): HandheldDisplay[];
  getCurrentDisplayId(): Promise<number>;
  moveToDisplay(displayId: number): Promise<boolean>;
  getGamepads(): string[];
  addListener(event: 'onVoiceKey', listener: (event: { phase: HandheldVoiceKeyPhase }) => void): EventSubscription;
  addListener(event: 'onKeyCaptured', listener: (event: { keyCode: number; name: string }) => void): EventSubscription;
  addListener(event: 'onSessionSend', listener: (event: { scope: string }) => void): EventSubscription;
};

export const cindyHandheld = requireOptionalNativeModule<CindyHandheldNative>('CindyHandheld');
