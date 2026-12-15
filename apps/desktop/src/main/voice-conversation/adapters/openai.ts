import type { SpeechAdapter } from './types.js';
import { openRouterSpeechRequiresMp3 } from '../openrouter.js';

const SAMPLE_RATE_KEYS = new Set(['rate', 'sample_rate', 'sample-rate']);
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 48_000;

function declaredSampleRate(contentType: string): number | undefined {
  for (const parameter of contentType.split(';').slice(1)) {
    const separator = parameter.indexOf('=');
    if (separator < 0) continue;
    if (!SAMPLE_RATE_KEYS.has(parameter.slice(0, separator).trim().toLowerCase())) continue;
    const rate = Number(parameter.slice(separator + 1).trim().replace(/^"|"$/g, ''));
    if (Number.isInteger(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE) return rate;
    return undefined;
  }
  return undefined;
}

export const openaiSpeechAdapter: SpeechAdapter = {
  contentTypes: ['audio/pcm', 'audio/x-pcm', 'application/octet-stream'],
  declaredSampleRate,
  request(prefix, input) {
    const mp3 = openRouterSpeechRequiresMp3(prefix, input.modelId);
    const voice = input.voice.trim();
    return {
      url: new URL(`${prefix}/audio/speech`),
      ...(mp3 ? { format: 'mp3' as const } : {}),
      body: JSON.stringify({
        model: input.modelId,
        ...(voice ? { voice } : {}),
        input: input.text,
        response_format: mp3 ? 'mp3' : 'pcm',
        ...(input.speed !== undefined ? { speed: input.speed } : {}),
      }),
    };
  },
  pcm: (body) => body,
};
