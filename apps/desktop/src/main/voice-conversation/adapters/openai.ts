import { MIMEType } from 'node:util';
import type { SpeechAdapter } from './types.js';
import { openRouterSpeechRequiresMp3 } from '../openrouter.js';

const SAMPLE_RATE_KEYS = new Set(['rate', 'sample_rate', 'sample-rate']);
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 48_000;

function declaredSampleRate(contentType: string): number | undefined {
  let mime: MIMEType;
  try {
    mime = new MIMEType(contentType.replace(/[ \t]*=[ \t]*/g, '='));
  } catch {
    return undefined;
  }
  for (const [key, value] of mime.params) {
    if (!SAMPLE_RATE_KEYS.has(key)) continue;
    const rate = Number(value);
    return Number.isInteger(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE
      ? rate : undefined;
  }
  return undefined;
}

export const openaiSpeechAdapter: SpeechAdapter = {
  contentTypes: ['audio/pcm', 'audio/x-pcm', 'application/octet-stream'],
  declaredSampleRate,
  request(prefix, input) {
    const mp3 = openRouterSpeechRequiresMp3(prefix, input.modelId);
    return {
      url: new URL(`${prefix}/audio/speech`),
      ...(mp3 ? { format: 'mp3' as const } : {}),
      body: JSON.stringify({
        model: input.modelId,
        voice: input.voice,
        input: input.text,
        response_format: mp3 ? 'mp3' : 'pcm',
        ...(input.speed !== undefined ? { speed: input.speed } : {}),
      }),
    };
  },
  pcm: (body) => body,
};
