import { describe, expect, it } from 'vitest';
import {
  BUNDLED_CATALOG,
  PROVIDER_MODEL_CATALOG,
  buildUserProvider,
  mergeDiscoveredRuntimeModels,
  parseModelsListResponse,
  providerPresetOAuth,
} from '@cindy/model-providers';
import { nativeProviderAdapterAliases } from '../../../../../../packages/maker-core/src/agents/pi/native-provider-adapter-source.js';
import { buildPiNativeProvidersFromConfigs } from '../pi-native-catalog.js';

const LOOPBACK_PROXY = 'http://127.0.0.1:18765';

describe('buildPiNativeProvidersFromConfigs GitHub Copilot adapter inference (#14313)', () => {
  it.each([
    ['openai-completions', '/chat/completions', 'mai-code-2'],
    ['anthropic-messages', '/v1/messages', 'future-messages-only'],
    ['openai-responses', '/responses', 'future-responses-only'],
  ] as const)(
    'infers github-copilot adapter for OAuth connections containing only an unlisted %s model',
    (expectedApi, endpointPath, modelId) => {
      const baseUrl = 'https://api.business.githubcopilot.com';
      const models = mergeDiscoveredRuntimeModels(
        [],
        parseModelsListResponse(
          { data: [{ id: modelId, supported_endpoints: [endpointPath] }] },
          `${baseUrl}/models`,
        )!,
      );
      const config = {
        id: 'copilot-unlisted-only',
        name: 'GitHub Copilot',
        auth: { method: 'oauth' as const, oauth: providerPresetOAuth('github-copilot')! },
        runtimes: {
          pi: {
            baseUrl,
            catalogPresetId: 'github-copilot',
            wireProtocol: 'openai-responses' as const,
            models,
          },
        },
      };
      const provider = buildUserProvider(config, {
        presets: BUNDLED_CATALOG.presets,
        modelRegistry: BUNDLED_CATALOG.modelRegistry,
      });
      const { providers, env } = buildPiNativeProvidersFromConfigs(
        [config],
        () => {
          throw new Error('OAuth must not read API keys');
        },
        undefined,
        undefined,
        { ...BUNDLED_CATALOG, providers: [provider] },
        LOOPBACK_PROXY,
      );
      expect(providers).toHaveLength(1);
      expect(providers[0]).toMatchObject({
        id: 'copilot-unlisted-only',
        adapterProvider: 'github-copilot',
        baseUrl: LOOPBACK_PROXY,
        cacheIdentityBaseUrl: baseUrl,
      });
      expect(providers[0]?.models[0]?.api ?? providers[0]?.api).toBe(expectedApi);
      expect(nativeProviderAdapterAliases(providers)).toEqual([
        { id: 'copilot-unlisted-only', name: 'GitHub Copilot', provider: 'github-copilot' },
      ]);
      expect(env).toEqual({});
    },
  );

  it('infers github-copilot adapter when an OAuth connection mixes unlisted models across all three Copilot APIs', () => {
    const baseUrl = 'https://api.individual.githubcopilot.com';
    const models = mergeDiscoveredRuntimeModels(
      [],
      parseModelsListResponse(
        {
          data: [
            { id: 'unlisted-chat', supported_endpoints: ['/chat/completions'] },
            { id: 'unlisted-messages', supported_endpoints: ['/v1/messages'] },
            { id: 'unlisted-responses', supported_endpoints: ['/responses'] },
          ],
        },
        `${baseUrl}/models`,
      )!,
    );
    const config = {
      id: 'copilot-all-unlisted',
      name: 'GitHub Copilot',
      auth: { method: 'oauth' as const, oauth: providerPresetOAuth('github-copilot')! },
      runtimes: {
        pi: {
          baseUrl,
          catalogPresetId: 'github-copilot',
          wireProtocol: 'openai-responses' as const,
          models,
        },
      },
    };
    const provider = buildUserProvider(config, {
      presets: BUNDLED_CATALOG.presets,
      modelRegistry: BUNDLED_CATALOG.modelRegistry,
    });
    const { providers } = buildPiNativeProvidersFromConfigs(
      [config],
      () => null,
      undefined,
      undefined,
      { ...BUNDLED_CATALOG, providers: [provider] },
      LOOPBACK_PROXY,
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]?.adapterProvider).toBe('github-copilot');
    expect(providers[0]?.models.map((model) => model.api ?? providers[0]!.api)).toEqual([
      'openai-completions',
      'anthropic-messages',
      'openai-responses',
    ]);
  });

  it.each([
    'https://api.individual.githubcopilot.com',
    'https://api.individual.githubcopilot.com/',
    'https://api.business.githubcopilot.com',
    'https://api.business.githubcopilot.com/v1',
    'https://api.enterprise.githubcopilot.com',
    'https://api.enterprise.githubcopilot.com:443/v1/',
    'https://api.githubcopilot.com',
    'https://copilot-api.acme.ghe.com',
    'https://copilot-api.acme.ghe.com/v1',
  ])('infers github-copilot adapter from official baseUrl %s without catalogPresetId', (baseUrl) => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-by-url',
          name: 'Copilot',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl,
              wireProtocol: 'openai-chat',
              models: [{ id: 'mai-code-2', api: 'openai-completions' }],
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]?.adapterProvider).toBe('github-copilot');
  });

  it('preserves github-copilot adapter for mixed listed and unlisted models on an official endpoint', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-mixed',
          name: 'Copilot',
          auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
          runtimes: {
            pi: {
              baseUrl: 'https://api.individual.githubcopilot.com',
              catalogPresetId: 'github-copilot',
              wireProtocol: 'anthropic-messages',
              models: [
                { id: 'gemini-4-carbon', name: 'Carbon' },
                { id: 'mai-code-2', api: 'openai-completions' },
              ],
            },
          },
        },
      ],
      () => null,
      undefined,
      undefined,
      undefined,
      LOOPBACK_PROXY,
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]?.adapterProvider).toBe('github-copilot');
  });

  it.each([
    'https://api.business.githubcopilot.com.example.org',
    'https://copilot-api.acme.ghe.com.evil.test',
    'https://proxy.example/v1',
    'https://api.individual.githubcopilot.com/models',
    'https://api.individual.githubcopilot.com/custom',
    'https://api.individual.githubcopilot.com?foo=bar',
    'https://api.individual.githubcopilot.com#frag',
    'https://api.individual.githubcopilot.com:8443',
    'http://api.individual.githubcopilot.com',
  ])('does not infer github-copilot adapter for non-official endpoint %s even with github-copilot preset', (baseUrl) => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-non-official',
          name: 'Proxy',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl,
              catalogPresetId: 'github-copilot',
              wireProtocol: 'openai-chat',
              models: [{ id: 'mai-code-2', api: 'openai-completions' }],
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]?.adapterProvider).toBeUndefined();
  });

  it('does not infer github-copilot adapter for a listed Copilot model on a custom proxy even with github-copilot preset', () => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-listed-proxy',
          name: 'Proxy',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'https://proxy.example/v1',
              catalogPresetId: 'github-copilot',
              wireProtocol: 'anthropic-messages',
              models: [{ id: 'claude-fable-5', api: 'anthropic-messages' }],
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]?.adapterProvider).toBeUndefined();
  });

  it.each([
    ['unlisted-only', [{ id: 'mai-code-2', api: 'openai-completions' as const }]],
    ['listed', [{ id: 'claude-fable-5', api: 'anthropic-messages' as const }]],
  ])('vetoes github-copilot adapter when runtime requestPath is set (%s)', (_label, models) => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-runtime-path',
          name: 'Copilot Custom Path',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'https://api.individual.githubcopilot.com',
              catalogPresetId: 'github-copilot',
              wireProtocol: 'anthropic-messages',
              requestPath: '/custom/messages',
              models,
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]?.adapterProvider).toBeUndefined();
  });

  it.each([
    ['unlisted + custom route endpoint', [
      { id: 'mai-code-2', api: 'openai-completions' as const },
      { id: 'relay-model', route: { baseUrl: 'https://proxy.example/v1', wireProtocol: 'openai-chat' as const } },
    ]],
    ['listed + custom route endpoint', [
      { id: 'gemini-4-carbon', name: 'Carbon' },
      { id: 'relay-model', route: { baseUrl: 'https://proxy.example/v1', wireProtocol: 'openai-chat' as const } },
    ]],
    ['unlisted + per-model requestPath', [
      { id: 'mai-code-2', api: 'openai-completions' as const },
      { id: 'custom-path', route: { baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'anthropic-messages' as const, requestPath: '/custom/messages' } },
    ]],
    ['listed + per-model requestPath', [
      { id: 'gemini-4-carbon', name: 'Carbon' },
      { id: 'custom-path', route: { baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'anthropic-messages' as const, requestPath: '/custom/messages' } },
    ]],
  ])('vetoes provider-level github-copilot adapter when connection mixes %s', (_label, models) => {
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-mixed-custom',
          name: 'Copilot Mixed',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'https://api.individual.githubcopilot.com',
              catalogPresetId: 'github-copilot',
              wireProtocol: 'openai-chat',
              models,
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(providers).toHaveLength(1);
    expect(providers[0]?.adapterProvider).toBeUndefined();
  });

  it('ignores stale mismatched model route while vetoing active matching custom route', () => {
    const stale = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-stale-route',
          name: 'Copilot',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'https://api.individual.githubcopilot.com',
              catalogPresetId: 'github-copilot',
              wireProtocol: 'openai-chat',
              models: [
                {
                  id: 'mai-code-2',
                  api: 'openai-completions',
                  route: {
                    baseUrl: 'https://proxy.example/v1',
                    wireProtocol: 'anthropic-messages',
                    requestPath: '/custom/messages',
                  },
                },
              ],
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(stale.providers[0]?.adapterProvider).toBe('github-copilot');

    const active = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-active-route',
          name: 'Copilot',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'https://api.individual.githubcopilot.com',
              catalogPresetId: 'github-copilot',
              wireProtocol: 'openai-chat',
              models: [
                {
                  id: 'mai-code-2',
                  api: 'openai-completions',
                  route: {
                    baseUrl: 'https://proxy.example/v1',
                    wireProtocol: 'openai-chat',
                  },
                },
              ],
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(active.providers[0]?.adapterProvider).toBeUndefined();
  });

  it.each([
    ['only openai-codex-responses', [{ id: 'codex-only' }], true],
    ['mixed unlisted + openai-codex-responses', [
      { id: 'mai-code-2', api: 'openai-completions' as const },
      { id: 'codex-only' },
    ], true],
    ['mixed listed + openai-codex-responses', [
      { id: 'gemini-4-carbon', name: 'Carbon' },
      { id: 'codex-only' },
    ], true],
    ['google-generative-ai', [{ id: 'gemini-custom', api: 'google-generative-ai' as const }], false],
    ['empty models', [], false],
  ])('does not infer github-copilot adapter for %s', (_label, models, withBundledCodex) => {
    const baseUrl = 'https://api.individual.githubcopilot.com';
    const bundled = withBundledCodex
      ? new Map([
          [
            'openai-codex',
            new Map([
              [
                'codex-only',
                {
                  id: 'codex-only',
                  api: 'openai-codex-responses' as const,
                  baseUrl,
                  name: 'Codex Only',
                  reasoning: true,
                  input: ['text'] as Array<'text' | 'image'>,
                  contextWindow: 128_000,
                  maxTokens: 16_384,
                },
              ],
            ]),
          ],
        ])
      : undefined;
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'copilot-non-copilot-api',
          name: 'Copilot',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl,
              catalogPresetId: 'github-copilot',
              wireProtocol: withBundledCodex ? undefined : 'openai-chat',
              models,
            },
          },
        },
      ],
      () => 'fixture-token',
      undefined,
      bundled,
    );
    expect(providers).toHaveLength(1);
    expect(
      providers[0]?.models.some(
        (model) => (model.api ?? providers[0]!.api) === 'openai-codex-responses',
      ),
    ).toBe(withBundledCodex);
    expect(providers[0]?.adapterProvider).toBeUndefined();
  });

  it('preserves non-Copilot custom connections and multi-adapter omission', () => {
    const openAiModel = PROVIDER_MODEL_CATALOG.providers.openai.find(
      (row) => row.execution.pi.api === 'openai-responses',
    )!;
    const copilotModel = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(
      (row) => row.execution.pi.api === 'openai-responses',
    )!;
    const { providers } = buildPiNativeProvidersFromConfigs(
      [
        {
          id: 'custom-openai',
          name: 'Custom OpenAI',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'https://api.openai.com/v1',
              wireProtocol: 'openai-responses',
              models: [{ id: 'my-unlisted-model', api: 'openai-responses' }],
            },
          },
        },
        {
          id: 'custom-anthropic',
          name: 'Custom Anthropic',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'https://api.anthropic.com',
              wireProtocol: 'anthropic-messages',
              models: [{ id: 'my-unlisted-claude', api: 'anthropic-messages' }],
            },
          },
        },
        {
          id: 'multi-adapter',
          name: 'Multi Adapter',
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: copilotModel.upstream,
              wireProtocol: 'openai-responses',
              models: [
                { id: copilotModel.id, api: 'openai-responses' },
                {
                  id: openAiModel.id,
                  route: { baseUrl: openAiModel.upstream, wireProtocol: 'openai-responses' },
                },
              ],
            },
          },
        },
      ],
      () => 'fixture-token',
    );
    expect(providers.map((provider) => provider.adapterProvider)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});
