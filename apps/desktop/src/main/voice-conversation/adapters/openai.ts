import { MIMEType } from 'node:util';
import type { SpeechAdapter } from './types.js';
import { openRouterSpeechRequiresMp3 } from '../openrouter.js';

export const openaiSpeechAdapter: SpeechAdapter = {
  contentTypes: ['audio/pcm', 'audio/x-pcm', 'application/octet-stream'],
  declaredSampleRate(contentType) {
    let mime: MIMEType;
    try {
      mime = new MIMEType(contentType);
    } catch {
      // The transport already accepted the trimmed media type. Keep the PCM readable.
      return undefined;
    }
    const { params } = mime;
    const rate = params.get('rate') ?? params.get('sample_rate') ?? params.get('sample-rate');
    if (!rate || !/^\d+$/.test(rate)) return undefined;
    const hz = Number(rate);
    return hz >= 8_000 && hz <= 96_000 ? hz : undefined;
  },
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
