import test from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from '@cindy/maker-core';
import type { Catalog as ProviderCatalog } from '@cindy/model-providers';
import { createHostMakerLifecycleHooks } from './runtime.js';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';

function makeCatalog(): ProviderCatalog {
  return {
    version: '1',
    providers: [
      {
        id: 'xd',
        name: 'Cindy',
        source: 'builtin',
        agents: ['claude-code', 'codex', 'pi'],
        auth: { method: 'apiKey' },
        routing: {},
        models: {
          'claude-code': [
            {
              id: 'deepseek/deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              contextWindow: 1_048_576,
              efforts: [],
              defaultEffort: null,
              status: 'active',
              supportsImageInput: false,
            },
            {
              id: 'claude-sonnet-4-6',
              name: 'Claude Sonnet 4.6',
              contextWindow: 200_000,
              efforts: [],
              defaultEffort: null,
              status: 'active',
              supportsImageInput: true,
            },
          ],
          codex: [
            {
              id: 'deepseek/deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              contextWindow: 1_048_576,
              efforts: [],
              defaultEffort: null,
              status: 'active',
              supportsImageInput: false,
            },
          ],
        },
      },
    ],
  };
}

test('createHostMakerLifecycleHooks blocks image input on non-vision CC and Codex models', (t) => {
  const sessionId = 'host-image-guard-test';
  setSessionProvider(sessionId, 'xd');
  t.after(() => clearSessionProvider(sessionId));

  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {}, preparePersonalization: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0],
    {
      readSessionForRun: undefined,
      modelContext: {
        getSelectableCatalog: () => makeCatalog(),
        resolveContextProviderId: () => 'xd',
      },
    },
  );

  const imageMessage = {
    type: 'user' as const,
    content: [
      { type: 'text' as const, text: 'describe this' },
      { type: 'image' as const, path: '/tmp/sample.png' },
    ],
  };

  for (const agentKind of ['claude-code', 'codex'] as const) {
    const fakeSession = {
      id: sessionId,
      agentKind,
      model: 'deepseek/deepseek-v4-pro',
      agentDeviceId: null,
    } as unknown as Session;
    assert.throws(
      () => hooks.assertUserInputSupported?.(fakeSession, imageMessage),
      /\[MODEL_IMAGE_INPUT_UNSUPPORTED\]/,
    );
  }

  const visionSession = {
    id: sessionId,
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-6',
    agentDeviceId: null,
  } as unknown as Session;
  assert.doesNotThrow(() => hooks.assertUserInputSupported?.(visionSession, imageMessage));
});
