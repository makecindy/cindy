import type { SpeechAdapter } from './types.js';
import { openRouterSpeechRequiresMp3 } from '../openrouter.js';

/** Content-Type parameter keys an OpenAI-compatible gateway may use for the PCM
 * rate. `bitrate` is a different quantity and must not be read as the rate. */
const SAMPLE_RATE_KEYS = new Set(['rate', 'sample_rate', 'sample-rate']);
const MIN_SAMPLE_RATE = 8_000;
/** Native playback on the receiving devices clamps to 48 kHz (mobile), so a rate
 * we cannot honor end to end keeps the 24 kHz contract rather than reporting a
 * number that makes phone playback slower than the provider intended. */
const MAX_SAMPLE_RATE = 48_000;

/** Fish Audio answers `audio/pcm;rate=44100;channels=1`; dropping the parameters
 * played its 44.1 kHz PCM at 24 kHz, lowering pitch ~10.5 semitones. */
function declaredSampleRate(contentType: string): number | undefined {
  for (const parameter of contentType.split(';').slice(1)) {
    const separator = parameter.indexOf('=');
    if (separator < 0) continue;
    if (!SAMPLE_RATE_KEYS.has(parameter.slice(0, separator).trim().toLowerCase())) continue;
    const rate = Number(parameter.slice(separator + 1).trim().replace(/^"|"$/g, ''));
    if (Number.isInteger(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE) return rate;
    // A malformed declaration is not authoritative: fall back to 24 kHz rather
    // than letting one bad gateway header change pitch.
    return undefined;
  }
  return undefined;
}

export const openaiSpeechAdapter: SpeechAdapter = {
  contentTypes: ['audio/pcm', 'audio/x-pcm', 'application/octet-stream'],
  declaredSampleRate,
  request(prefix, input) {
    // OpenRouter's MiniMax adapter rejects PCM; direct MiniMax and compatible
    // gateways keep their existing contracts. Do not retry a paid PCM request.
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
