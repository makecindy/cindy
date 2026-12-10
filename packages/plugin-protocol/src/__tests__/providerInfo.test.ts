import { describe, expect, it } from 'vitest';
import { parseGhostProviderInfoRequest } from '../providerInfo.js';

describe('provider-info request', () => {
  it('validates native, device, shared, grouped, and plugin engine provider IDs', () => {
    for (const providerId of ['openai', 'device:peer:openai', 'share:member', 'src:group', 'acp-plugin:engine@account']) {
      expect(parseGhostProviderInfoRequest({ providerId, modelId: 'org/model', agentKind: 'codex', sessionId: 'task-1' }))
        .toEqual({ providerId, modelId: 'org/model', agentKind: 'codex', sessionId: 'task-1' });
    }
  });

  it.each([
    null, [], {}, { providerId: 1 }, { providerId: 'https://host' }, { providerId: 'name@example.com' },
    { providerId: 'a'.repeat(257) }, { providerId: 'openai', modelId: 'a'.repeat(257) },
    { providerId: 'openai', modelId: null }, { providerId: 'openai', agentKind: 1 },
    { providerId: 'openai', sessionId: 'x\n' }, { providerId: 'openai', sessionId: 'a'.repeat(129) },
    { providerId: 'openai', device: 'other' },
  ])('rejects malformed or unknown arguments (%j)', (value) => {
    expect(parseGhostProviderInfoRequest(value)).toBeNull();
  });
});
