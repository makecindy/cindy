import type { AudioProcessingConfig, WebMicAudioEngineOptions } from './WebMicAudioEngine';

export const VOICE_INPUT_CAPTURE_CHUNK_MS = 40;
export const VOICE_INPUT_CAPTURE_LATENCY_MS = 10;

export const VOICE_INPUT_CAPTURE_PROCESSING: AudioProcessingConfig = {
  echoCancellation: false,
  noiseSuppression: true,
  autoGainControl: false,
};

export function createVoiceInputAudioProfile(
  fastActivationEnabled: boolean,
): Pick<WebMicAudioEngineOptions, 'chunkMs' | 'audioProcessing' | 'latencyMs' | 'keepAlive'> {
  return {
    chunkMs: VOICE_INPUT_CAPTURE_CHUNK_MS,
    audioProcessing: VOICE_INPUT_CAPTURE_PROCESSING,
    latencyMs: VOICE_INPUT_CAPTURE_LATENCY_MS,
    keepAlive: fastActivationEnabled,
  };
}
