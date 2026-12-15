import { describe, expect, it, vi } from 'vitest';
import {
  BUNDLED_CATALOG,
  buildUserProvider,
  parseModelsListResponse,
  type CustomProviderConfig,
  type Provider,
} from '@cindy/model-providers';
import {
  isCustomImageProvider,
  isCustomVideoProvider,
  resolveCustomMediaConnection,
} from '../customMediaConnection.js';
import { createCustomImageChannel } from '../customImageChannel.js';
import {
  validateCustomVideoBody,
  videoConnectionRevision,
} from '../../cindy-media/customVideoProtocol.js';
import {
  CANONICAL_MAGPIE_PROVIDER_ID,
  resolveMagpieProviderTarget,
} from '../../../shared/magpieIdentity.js';

const MAGPIE_BASE_URL = 'http://127.0.0.1:3425/v1';

function buildMagpieProviderFromDiscovery(
  baseUrl = MAGPIE_BASE_URL,
  id = CANONICAL_MAGPIE_PROVIDER_ID,
): Provider {
  const discovered = parseModelsListResponse({
    object: 'list',
    data: [
      { id: 'gpt-image-1', name: 'GPT Image 1', kind: 'image', owned_by: 'openai' },
      { id: 'sora-2', name: 'Sora 2', kind: 'video', owned_by: 'openai' },
      { id: 'kokoro-82m', name: 'Kokoro 82M', kind: 'speech', owned_by: 'local' },
      { id: 'whisper-large-v3', name: 'Whisper Large v3', kind: 'transcription', owned_by: 'local' },
    ],
  }) ?? [];
  const runtimeModels = discovered.map((item) => ({
    id: item.id,
    name: item.name,
    mode: item.discoveredMetadata?.mode,
    modalities: item.discoveredMetadata?.modalities,
    discoveredMetadata: item.discoveredMetadata,
  }));
  const config: CustomProviderConfig = {
    id,
    name: 'Magpie',
    auth: { method: 'none' },
    runtimes: {
      'claude-code': {
        baseUrl: baseUrl.replace(/\/v1$/, ''),
        catalogPresetId: 'magpie',
        models: runtimeModels,
      },
      codex: {
        baseUrl,
        catalogPresetId: 'magpie',
        models: runtimeModels,
      },
      pi: {
        baseUrl,
        catalogPresetId: 'magpie',
        models: runtimeModels,
      },
    },
  };
  return buildUserProvider(config, {
    presets: BUNDLED_CATALOG.presets,
  });
}

describe('Magpie native image and video media wiring', () => {
  it('wires discovered image_generation and video_generation models to pi openai-images and openai-videos', async () => {
    const provider = buildMagpieProviderFromDiscovery();

    expect(provider.id).toBe('magpie');
    expect(provider.routing.pi?.imageApi).toBe('openai-images');
    expect(provider.routing.pi?.videoApi).toBe('openai-videos');
    expect(isCustomImageProvider(provider)).toBe(true);
    expect(isCustomVideoProvider(provider)).toBe(true);

    const opts = {
      getProvider: () => provider,
      readApiKey: () => null,
      isOwnerBoundaryPending: () => false,
    };

    const imageConn = resolveCustomMediaConnection(opts, 'gpt-image-1', 'image');
    expect(imageConn).toEqual({
      agent: 'pi',
      baseUrl: MAGPIE_BASE_URL,
      headers: {},
    });

    const videoConn = resolveCustomMediaConnection(opts, 'sora-2', 'video');
    expect(videoConn).toEqual({
      agent: 'pi',
      baseUrl: MAGPIE_BASE_URL,
      headers: {},
      videoApi: 'openai-videos',
    });

    expect(() =>
      validateCustomVideoBody(
        { prompt: 'a cat riding a skateboard', seconds: '4', size: '1280x720' },
        false,
        videoConn!.videoApi,
        'sora-2',
      ),
    ).not.toThrow();

    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgo=' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const beforeDispatch = vi.fn();
    const channel = createCustomImageChannel({
      ...opts,
      getOwnerScopeKey: () => 'local',
      fetchImplementation: fetchMock,
      beforeDispatch,
    });

    expect(channel.ready()).toBe(true);
    expect(channel.isModelReady?.('gpt-image-1')).toBe(true);

    const result = await channel.generateImage({
      model: 'gpt-image-1',
      prompt: 'red apple on a wooden desk',
    });
    expect(result.data[0]?.b64_json).toBe('iVBORw0KGgo=');
    expect(beforeDispatch).toHaveBeenCalledWith('gpt-image-1');
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${MAGPIE_BASE_URL}/images/generations`);
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(headers.get('authorization')).toBeNull();
  });

  it('preserves canonical magpie provider identity, media connections, and video revision across reconnects', () => {
    const first = buildMagpieProviderFromDiscovery();
    const target = resolveMagpieProviderTarget([{ ...first, connected: true }], [MAGPIE_BASE_URL]);
    expect(target.id).toBe(CANONICAL_MAGPIE_PROVIDER_ID);
    expect(target.existing?.id).toBe(CANONICAL_MAGPIE_PROVIDER_ID);

    const reconnected = buildMagpieProviderFromDiscovery(MAGPIE_BASE_URL, target.id);

    expect(reconnected.id).toBe(first.id);
    expect(reconnected.id).toBe('magpie');

    const firstVideoConn = resolveCustomMediaConnection(
      { getProvider: () => first, readApiKey: () => null, isOwnerBoundaryPending: () => false },
      'sora-2',
      'video',
    );
    const reconnectedVideoConn = resolveCustomMediaConnection(
      { getProvider: () => reconnected, readApiKey: () => null, isOwnerBoundaryPending: () => false },
      'sora-2',
      'video',
    );
    expect(reconnectedVideoConn).toEqual(firstVideoConn);
    expect(videoConnectionRevision(reconnected.id, 'sora-2', reconnectedVideoConn!)).toBe(
      videoConnectionRevision(first.id, 'sora-2', firstVideoConn!),
    );
  });
});
