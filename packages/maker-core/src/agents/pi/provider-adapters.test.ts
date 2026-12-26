import { expect, it } from 'vitest';
import { loadPiProviderAdapter } from './provider-adapters.js';

it('deduplicates simultaneous first use and rejects unsupported adapter names', async () => {
  const first = loadPiProviderAdapter('openai-completions');
  expect(loadPiProviderAdapter('openai-completions')).toBe(first);
  expect((await first).streamSimple).toBeTypeOf('function');
  expect(() => loadPiProviderAdapter('constructor')).toThrow('Native API is not supported');
});

it.each([
  'openai-responses', 'anthropic-messages', 'google-generative-ai', 'google-vertex',
  'azure-openai-responses', 'bedrock-converse-stream', 'mistral-conversations',
])('loads the native %s adapter', async api => {
  expect((await loadPiProviderAdapter(api)).streamSimple).toBeTypeOf('function');
});
