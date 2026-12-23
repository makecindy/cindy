import type { ProviderStreams } from '@earendil-works/pi-ai';

function importAdapter(api: string): Promise<ProviderStreams> {
  switch (api) {
    case 'openai-completions': return import('@earendil-works/pi-ai/api/openai-completions');
    case 'openai-responses': return import('@earendil-works/pi-ai/api/openai-responses');
    case 'anthropic-messages': return import('@earendil-works/pi-ai/api/anthropic-messages');
    case 'google-generative-ai': return import('@earendil-works/pi-ai/api/google-generative-ai');
    case 'google-vertex': return import('@earendil-works/pi-ai/api/google-vertex');
    case 'azure-openai-responses': return import('@earendil-works/pi-ai/api/azure-openai-responses');
    case 'bedrock-converse-stream': return import('@earendil-works/pi-ai/api/bedrock-converse-stream');
    case 'mistral-conversations': return import('@earendil-works/pi-ai/api/mistral-conversations');
    default: throw new Error('Native API is not supported by the bundled Pi adapter');
  }
}

const pending = new Map<string, Promise<ProviderStreams>>();

export function loadPiProviderAdapter(api: string): Promise<ProviderStreams> {
  const cached = pending.get(api);
  if (cached) return cached;
  const loading = importAdapter(api).catch(error => {
    pending.delete(api);
    throw error;
  });
  pending.set(api, loading);
  return loading;
}
