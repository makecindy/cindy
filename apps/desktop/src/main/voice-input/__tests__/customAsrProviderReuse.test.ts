import { describe, expect, it } from 'vitest';
import { buildUserProvider, type Catalog, type Provider } from '@cindy/model-providers';

import {
  listReusableCustomAsrProviders,
  resolveCustomAsrHttpConnection,
} from '../customAsrProviderReuse.js';

function makeProvider(overrides: Partial<Provider> & Pick<Provider, 'id' | 'name'>): Provider {
  return {
    source: 'user',
    auth: { method: 'apiKey' },
    models: {},
    routing: {},
    ...overrides,
  } as Provider;
}

describe('customAsrProviderReuse', () => {
  const catalog = {
    providers: [
      makeProvider({
        id: 'xd',
        name: 'Cindy Gateway',
        source: 'builtin',
        routing: {
          codex: {
            upstream: 'https://gateway.cindy.invalid/v1',
            wireProtocol: 'openai-responses',
            authStrategy: 'api-key-header',
          },
        },
      }),
      makeProvider({
        id: 'openai-api',
        name: 'OpenAI API',
        routing: {
          codex: {
            upstream: 'https://api.openai.com/v1',
            wireProtocol: 'openai-responses',
            authStrategy: 'api-key-header',
          },
        },
      }),
      makeProvider({
        id: 'local-whisper',
        name: 'Local Speaches',
        auth: { method: 'none' },
        routing: {
          pi: {
            upstream: 'http://127.0.0.1:8000',
            wireProtocol: 'openai-chat',
            authStrategy: 'none',
          },
        },
      }),
      makeProvider({
        id: 'anthropic-only',
        name: 'Claude Relay',
        routing: {
          'claude-code': {
            upstream: 'https://claude.example.test',
            wireProtocol: 'anthropic-messages',
            authStrategy: 'api-key-header',
          },
        },
      }),
      makeProvider({
        id: 'missing-key-relay',
        name: 'No Key Relay',
        routing: {
          pi: {
            upstream: 'https://relay.example.test/custom',
            wireProtocol: 'openai-chat',
            authStrategy: 'api-key-header',
          },
        },
      }),
      makeProvider({
        id: 'oauth-provider',
        name: 'OAuth Provider',
        auth: { method: 'oauth' },
        routing: {
          codex: {
            upstream: 'https://oauth.example.test/v1',
            wireProtocol: 'openai-responses',
            authStrategy: 'oauth-token',
          },
        },
      }),
    ],
  } as unknown as Catalog;

  const keys: Record<string, string> = {
    'openai-api:codex': 'sk-openai-reused',
    'xd:codex': 'sk-gateway-must-never-be-used',
  };
  const readKey = (providerId: string, agent: string) => keys[`${providerId}:${agent}`] ?? null;

  it.each(['codex', 'pi'] as const)('uses the configured %s runtime endpoint and key together', (agent) => {
    const provider = buildUserProvider({
      id: 'asr-relay',
      name: 'ASR Relay',
      runtimes: {
        codex: { baseUrl: 'https://codex.example.test/v1', wireProtocol: 'openai-responses', models: [] },
        pi: { baseUrl: 'https://pi.example.test/v1', wireProtocol: 'openai-chat', models: [] },
      },
    });
    expect(provider.routing.codex?.wireProtocol).toBeUndefined();
    const runtimeCatalog = { ...catalog, providers: [provider] };
    const readRuntimeKey = (_id: string, runtime: string) => runtime === agent ? 'runtime-key' : null;
    expect(listReusableCustomAsrProviders(runtimeCatalog, readRuntimeKey)).toEqual([
      expect.objectContaining({
        baseUrl: `https://${agent}.example.test/v1`,
        supported: true,
        credentialConfigured: true,
      }),
    ]);
    expect(resolveCustomAsrHttpConnection(
      { protocol: 'openai-http-batch', websocketUrl: '', model: 'whisper-1', providerId: provider.id },
      runtimeCatalog,
      readRuntimeKey,
      () => null,
    )).toMatchObject({
      ok: true,
      endpointUrl: `https://${agent}.example.test/v1/audio/transcriptions`,
      apiKey: 'runtime-key',
    });
  });

  it('reports incompatible authentication as unsupported', () => {
    const provider = makeProvider({
      id: 'unsupported-auth',
      name: 'Unsupported auth',
      routing: { codex: {
        upstream: 'https://relay.example.test/v1',
        wireProtocol: 'openai-responses',
        authStrategy: 'none',
      } },
    });
    expect(listReusableCustomAsrProviders({ ...catalog, providers: [provider] }, readKey)).toEqual([
      expect.objectContaining({ supported: false, credentialConfigured: false }),
    ]);
  });

  it('lists only user OpenAI-compatible providers and never exposes secrets or Cindy gateway', () => {
    const list = listReusableCustomAsrProviders(catalog, readKey);
    expect(list.map((p) => p.id)).toEqual(['openai-api', 'local-whisper', 'missing-key-relay']);
    expect(list.find((p) => p.id === 'openai-api')).toEqual({
      id: 'openai-api',
      name: 'OpenAI API',
      baseUrl: 'https://api.openai.com/v1',
      authMethod: 'apiKey',
      credentialConfigured: true,
      supported: true,
    });
    expect(list.find((p) => p.id === 'local-whisper')).toEqual({
      id: 'local-whisper',
      name: 'Local Speaches',
      baseUrl: 'http://127.0.0.1:8000',
      authMethod: 'none',
      credentialConfigured: true,
      supported: true,
    });
    expect(list.find((p) => p.id === 'missing-key-relay')).toMatchObject({
      credentialConfigured: false,
      supported: true,
    });
    expect(JSON.stringify(list)).not.toContain('sk-openai-reused');
  });

  it('reuses baseUrl and credential from a configured OpenAI-compatible provider without touching standalone key', () => {
    const result = resolveCustomAsrHttpConnection(
      { protocol: 'openai-http-batch', websocketUrl: '', model: 'whisper-1', providerId: 'openai-api' },
      catalog,
      readKey,
      () => 'sk-standalone-unused',
    );
    expect(result).toEqual({
      ok: true,
      source: 'provider',
      providerId: 'openai-api',
      endpointUrl: 'https://api.openai.com/v1/audio/transcriptions',
      apiKey: 'sk-openai-reused',
      allowUnauthenticated: false,
    });
  });

  it('supports loopback no-auth provider reuse without requiring an API key', () => {
    const result = resolveCustomAsrHttpConnection(
      { protocol: 'openai-http-batch', websocketUrl: '', model: 'faster-whisper', providerId: 'local-whisper' },
      catalog,
      readKey,
      () => null,
    );
    expect(result).toEqual({
      ok: true,
      source: 'provider',
      providerId: 'local-whisper',
      endpointUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
      apiKey: null,
      allowUnauthenticated: true,
    });
  });

  it('fails explicitly without falling back to Cindy gateway for disallowed, missing, unsupported, or unauthenticated providers', () => {
    expect(resolveCustomAsrHttpConnection(
      { protocol: 'openai-http-batch', websocketUrl: '', model: 'whisper-1', providerId: 'xd' },
      catalog,
      readKey,
      () => null,
    )).toMatchObject({ ok: false, failureReason: 'custom-asr-provider-unavailable' });

    expect(resolveCustomAsrHttpConnection(
      { protocol: 'openai-http-batch', websocketUrl: '', model: 'whisper-1', providerId: 'deleted-provider' },
      catalog,
      readKey,
      () => null,
    )).toMatchObject({ ok: false, failureReason: 'custom-asr-provider-unavailable' });

    expect(resolveCustomAsrHttpConnection(
      { protocol: 'openai-http-batch', websocketUrl: '', model: 'whisper-1', providerId: 'anthropic-only' },
      catalog,
      readKey,
      () => null,
    )).toMatchObject({ ok: false, failureReason: 'custom-asr-provider-unavailable' });

    expect(resolveCustomAsrHttpConnection(
      { protocol: 'openai-http-batch', websocketUrl: '', model: 'whisper-1', providerId: 'missing-key-relay' },
      catalog,
      readKey,
      () => 'sk-standalone-must-not-be-used',
    )).toMatchObject({ ok: false, failureReason: 'custom-asr-key-missing' });
  });
});
