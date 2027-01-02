import type { VoiceInputErrorCode } from '@cindy/voice-input-core';
import {
  VOICE_CONVERSATION_ACTIVE_MESSAGE,
  VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE,
  VOICE_INPUT_RATE_LIMITED_MESSAGE,
} from '../../shared/voiceInputErrors';

export const VOICE_INPUT_ERROR_CODE_KEYS: Record<VoiceInputErrorCode, string> = {
  empty_transcript: 'voiceInputOverlay.emptyTranscript',
  connection_interrupted: 'voiceInputOverlay.connectionInterrupted',
  recognition_stalled: 'voiceInputOverlay.recognitionStalled',
};

const VOICE_INPUT_SERVICE_CONNECTION_ERROR_PATTERN =
  /\b(ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|TLS)\b|getaddrinfo|network|websocket|timed out|fetch failed|certificate|self[- ]signed/i;

export function isVoiceInputServiceConnectionError(message: string): boolean {
  return VOICE_INPUT_SERVICE_CONNECTION_ERROR_PATTERN.test(message);
}

export function getVoiceInputErrorMessageKey(message: string): string | undefined {
  if (message === VOICE_CONVERSATION_ACTIVE_MESSAGE) return 'bots.voiceMode.finishBeforeDictation';
  if (message === VOICE_INPUT_RATE_LIMITED_MESSAGE) return 'voiceInputOverlay.rateLimited';
  if (message === VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE) return 'voiceInputOverlay.localModelUnavailable';
  if (isVoiceInputServiceConnectionError(message)) return 'voiceInputOverlay.asrServiceUnavailable';
  return undefined;
}
