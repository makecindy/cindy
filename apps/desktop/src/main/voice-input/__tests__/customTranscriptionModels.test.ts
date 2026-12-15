import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Catalog, Provider } from '@cindy/model-providers';
import {
  customTranscriptionModels,
  resolveCustomTranscriptionConnection,
  type CustomTranscriptionCatalogDeps,
} from '../customTranscriptionModels.js';

const outboundFetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  outboundFetch: (...args: unknown[]) => outboundFetchMock(...args),
}));

vi.mock('../../model-access/gatewayKeyRejection.js', () => ({
  reportCindyGatewayKeyRejected: vi.fn(),
}));

import { LiteLlmTranscriptionProvider } from '../LiteLlmTranscriptionProvider.js';
import type { AsrEvent } from '@cindy/voice-input-core';

function makeCustomProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'magpie',
    name: 'Magpie',
    source: 'user',
    agents: ['pi'],
    auth: { method: 'none' },
    models: {
      pi: [
        {
          id: 'whisper-large-v3',
          name: 'Whisper Large v3',
          mode: 'audio_transcription',
          contextWindow: 0,
          efforts: [],
          defaultEffort: 'medium',
          discoveredMetadata: {
            mode: 'audio_transcription',
            nativeApi: 'openai-audio-transcriptions',
          },
        },
      ],
    },
    audioModels: [
      {
        id: 'whisper-large-v3',
        name: 'Whisper Large v3',
        mode: 'audio_transcription',
        nativeApi: 'openai-audio-transcriptions',
        sourceAgent: 'pi',
      },
    ],
    routing: {
      pi: {
        upstream: 'http://127.0.0.1:3425/v1',
        authStrategy: 'none',
        wireProtocol: 'openai-chat',
      },
    },
    ...overrides,
  };
}

function makeDeps(providers: Provider[], overrides: Partial<CustomTranscriptionCatalogDeps> = {}): CustomTranscriptionCatalogDeps {
  const catalog: Catalog = {
    schemaVersion: 4,
    providers,
    modelRegistry: { schemaVersion: 4, models: [], baseModels: [] },
  } as unknown as Catalog;
  return {
    catalog,
    disabled: () => false,
    readKey: (providerId, agent) => `${providerId}-${agent}-key`,
    ...overrides,
  };
}

describe('customTranscriptionModels', () => {
  afterEach(() => {
    outboundFetchMock.mockReset();
  });

  it('discovers loopback Magpie audio_transcription models with auth.method=none and resolves connection', () => {
    const deps = makeDeps([makeCustomProvider()]);
    const models = customTranscriptionModels(deps);
    expect(models).toEqual([
      {
        key: 'provider-transcription:magpie:pi:whisper-large-v3',
        providerId: 'magpie',
        providerName: 'Magpie',
        agent: 'pi',
        modelId: 'whisper-large-v3',
        modelName: 'Whisper Large v3',
        authMethod: 'none',
      },
    ]);
    expect(
      resolveCustomTranscriptionConnection(deps, {
        providerId: 'magpie',
        agent: 'pi',
        modelId: 'whisper-large-v3',
      }),
    ).toEqual({
      providerId: 'magpie',
      agent: 'pi',
      modelId: 'whisper-large-v3',
      baseUrl: 'http://127.0.0.1:3425/v1',
      endpointPath: '/audio/transcriptions',
      headers: {},
      allowNoAuth: true,
    });
  });

  it('rejects non-loopback no-auth providers and supports apiKey custom providers', () => {
    const remoteNoAuth = makeCustomProvider({
      id: 'remote-no-auth',
      routing: {
        pi: {
          upstream: 'https://remote.example/v1',
          authStrategy: 'none',
          wireProtocol: 'openai-chat',
        },
      },
    });
    expect(customTranscriptionModels(makeDeps([remoteNoAuth]))).toEqual([]);

    const apiKeyProvider = makeCustomProvider({
      id: 'my-proxy',
      name: 'My Proxy',
      auth: { method: 'apiKey' },
      routing: {
        pi: {
          upstream: 'https://proxy.example',
          authStrategy: 'api-key-header',
          wireProtocol: 'openai-chat',
          headerOverride: {
            Authorization: 'stale',
            'X-Workspace': 'ws-1',
          },
        },
      },
    });
    const deps = makeDeps([apiKeyProvider]);
    expect(
      resolveCustomTranscriptionConnection(deps, {
        providerId: 'my-proxy',
        agent: 'pi',
        modelId: 'whisper-large-v3',
      }),
    ).toEqual({
      providerId: 'my-proxy',
      agent: 'pi',
      modelId: 'whisper-large-v3',
      baseUrl: 'https://proxy.example/v1',
      endpointPath: '/audio/transcriptions',
      headers: { 'x-workspace': 'ws-1' },
      apiKey: 'my-proxy-pi-key',
      allowNoAuth: false,
    });
  });

  it('uploads recorded PCM as WAV to Magpie /v1/audio/transcriptions without Authorization header', async () => {
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    outboundFetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(url);
      requestInit = init;
      return new Response(JSON.stringify({ text: '你好 Magpie' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const connection = resolveCustomTranscriptionConnection(makeDeps([makeCustomProvider()]), {
      providerId: 'magpie',
      agent: 'pi',
      modelId: 'whisper-large-v3',
    });
    expect(connection).not.toBeNull();

    const events: AsrEvent[] = [];
    const provider = new LiteLlmTranscriptionProvider({
      proxyApiKey: connection!.apiKey,
      allowNoAuth: connection!.allowNoAuth,
      baseUrl: connection!.baseUrl,
      endpointPath: connection!.endpointPath,
      headers: connection!.headers,
      languageFormat: 'openai',
      isCindyGateway: false,
      model: connection!.modelId,
      sourceLanguage: 'zh-CN',
    });
    provider.onEvent((event) => events.push(event));

    await provider.start();
    provider.appendAudio(new ArrayBuffer(3200));
    await provider.flushAudio();

    const form = requestInit?.body as FormData;
    expect(requestUrl).toBe('http://127.0.0.1:3425/v1/audio/transcriptions');
    expect(requestInit?.headers).toEqual({});
    expect(form.get('model')).toBe('whisper-large-v3');
    expect(form.get('language')).toBe('zh');
    expect(form.get('file')).toBeInstanceOf(Blob);
    expect(events).toContainEqual(expect.objectContaining({ type: 'stable', text: '你好 Magpie' }));
  });
});
