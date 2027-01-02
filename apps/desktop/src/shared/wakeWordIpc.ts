import type { VoiceCallBot } from './voiceConversation';

export const WAKE_WORD_CHANNELS = {
  status: 'wake-word:status',
  getStatus: 'wake-word:get-status',
  audio: 'wake-word:audio',
  capture: 'wake-word:capture',
  detected: 'wake-word:detected',
  timing: 'wake-word:timing',
  captureError: 'wake-word:capture-error',
  triggerError: 'wake-word:trigger-error',
} as const;

export type WakeWordError =
  | 'unsupported'
  | 'model_missing'
  | 'no_hotwords'
  | 'microphone'
  | 'engine';

export type WakeWordStatus = {
  enabled: boolean;
  downloading?: boolean;
  listening: boolean;
  epoch: number;
  supported: boolean;
  phraseCount: number;
  unresolved: string[];
  error: WakeWordError | null;
};

export type WakeWordDetection = {
  bot: VoiceCallBot;
  sessionId: string;
  phrase: string;
  detectedAt: number;
  epoch: number;
};

export type WakeWordCaptureCommand = { enabled: boolean; epoch: number };

export type WakeWordTriggerError = {
  botId: string;
  reason: 'no_target' | 'error';
};

export type WakeWordTiming = {
  botId: string;
  sessionId: string;
  detectedAt: number;
  readyAt: number;
  startAcceptedAt: number;
  startAccepted: boolean;
  connectedAt?: number;
};

export interface WakeWordApi {
  getStatus(): Promise<WakeWordStatus>;
  sendAudio(pcm: ArrayBuffer, epoch: number): void;
  reportCaptureError(message: string, epoch: number): void;
  reportTiming(timing: WakeWordTiming): void;
  onStatus(callback: (status: WakeWordStatus) => void): () => void;
  onCapture(callback: (command: WakeWordCaptureCommand) => void): () => void;
  onDetected(callback: (detection: WakeWordDetection) => void): () => void;
  onTriggerError(callback: (error: WakeWordTriggerError) => void): () => void;
}
