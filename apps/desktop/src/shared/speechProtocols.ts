export const SPEECH_PROTOCOLS = [
  'openai',
  'elevenlabs',
  'minimax',
  'qwen-tts',
  'dashscope-tts',
] as const;
export type SpeechProtocol = (typeof SPEECH_PROTOCOLS)[number];
export type SpeechSpeedRange = { min: number; max: number } | null;

export function speechSpeedRange(
  modelId: string,
  protocol?: SpeechProtocol,
  routeRange?: SpeechSpeedRange,
): SpeechSpeedRange {
  if (routeRange !== undefined) return routeRange;
  switch (protocol) {
    case 'elevenlabs':
      return /(?:^|\/)eleven_v3(?:_|$)/i.test(modelId) ? null : { min: 0.7, max: 1.2 };
    case 'dashscope-tts':
    case 'minimax':
      return { min: 0.5, max: 2 };
    case 'openai':
      if (modelId === 'qwen/qwen-audio-3.1-tts-plus') return { min: 0.5, max: 2 };
      return { min: 0.25, max: 4 };
    default:
      return null;
  }
}

export function isSpeechSpeedSupported(
  modelId: string,
  protocol: SpeechProtocol,
  speed: number | undefined,
  routeRange?: SpeechSpeedRange,
): boolean {
  if (speed === undefined) return true;
  const range = speechSpeedRange(modelId, protocol, routeRange);
  return !!range && Number.isFinite(speed) && speed >= range.min && speed <= range.max;
}

export function resolveSpeechSpeed(
  modelId: string,
  protocol: SpeechProtocol | undefined,
  speed?: number,
  routeRange?: SpeechSpeedRange,
) {
  const range = speechSpeedRange(modelId, protocol, routeRange);
  return range && speed !== undefined && Number.isFinite(speed)
    ? Math.min(range.max, Math.max(range.min, speed))
    : undefined;
}

export function speechTextLimit(protocol: SpeechProtocol): number | undefined {
  return protocol === 'qwen-tts' ? 600 : undefined;
}

export function isQwenHttpModel(id: string): boolean {
  return id === 'qwen3-tts-flash';
}
export function isQwenAudioHttpModel(id: string): boolean {
  return [
    'qwen-audio-3.1-tts-flash',
    'qwen-audio-3.0-tts-plus',
    'qwen-audio-3.0-tts-flash',
  ].includes(id);
}
export function isCosyVoiceHttpModel(id: string): boolean {
  return [
    'cosyvoice-v2',
    'cosyvoice-v3-plus',
    'cosyvoice-v3-flash',
    'cosyvoice-v3.5-plus',
    'cosyvoice-v3.5-flash',
  ].includes(id);
}
