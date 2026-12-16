import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, type ProviderView } from '@cindy/model-providers';
import {
  CANONICAL_MAGPIE_PROVIDER_ID,
  findExistingMagpieProvider,
  isDefaultMagpieEndpoint,
  isLegacyMagpieProviderId,
  isMagpieProviderConfig,
  isMagpieProviderView,
  resolveMagpieProviderTarget,
} from '../magpieIdentity.js';
import { presetConnectionRuntime } from '../presetConnectionRuntime.js';

function makeMagpieView(id: string, baseUrl = 'http://127.0.0.1:3425/v1'): ProviderView {
  const provider = buildUserProvider(
    {
      id,
      name: 'Magpie',
      runtimes: {
        pi: {
          catalogPresetId: 'magpie',
          baseUrl,
          wireProtocol: 'openai-chat',
          models: [{ id: 'auto/default', name: 'Auto Default' }],
        },
      },
    },
    { presets: BUNDLED_CATALOG.presets },
  );
  return { ...provider, connected: true };
}

describe('magpieIdentity', () => {
  it('recognizes default loopback Magpie endpoints and legacy Magpie IDs', () => {
    expect(isDefaultMagpieEndpoint('http://127.0.0.1:3425')).toBe(true);
    expect(isDefaultMagpieEndpoint('http://localhost:3425/v1')).toBe(true);
    expect(isDefaultMagpieEndpoint('http://127.0.0.1:3425/v1/models?kind=all')).toBe(true);
    expect(isDefaultMagpieEndpoint('http://127.0.0.1:4000/v1')).toBe(false);

    expect(isLegacyMagpieProviderId('magpie-3bbf8227')).toBe(true);
    expect(isLegacyMagpieProviderId('magpie-2')).toBe(true);
    expect(isLegacyMagpieProviderId('magpie')).toBe(false);
    expect(isLegacyMagpieProviderId('openai')).toBe(false);
  });

  it('resolves canonical magpie ID on first connect and preserves existing ID on reconnect', () => {
    const first = resolveMagpieProviderTarget([], ['http://127.0.0.1:3425/v1']);
    expect(first).toEqual({ id: CANONICAL_MAGPIE_PROVIDER_ID, existing: undefined });

    const canonicalView = makeMagpieView('magpie');
    expect(isMagpieProviderView(canonicalView)).toBe(true);
    expect(resolveMagpieProviderTarget([canonicalView], ['http://localhost:3425/v1'])).toEqual({
      id: 'magpie',
      existing: canonicalView,
    });

    const legacyView = makeMagpieView('magpie-3bbf8227');
    expect(isMagpieProviderView(legacyView)).toBe(true);
    expect(findExistingMagpieProvider([legacyView], ['http://127.0.0.1:3425/v1'])).toBe(legacyView);
    expect(resolveMagpieProviderTarget([legacyView], ['http://127.0.0.1:3425/v1'])).toEqual({
      id: 'magpie-3bbf8227',
      existing: legacyView,
    });

    const secondInstance = resolveMagpieProviderTarget([canonicalView], ['http://127.0.0.1:4444/v1']);
    expect(secondInstance.id).toBe('magpie-2');
    expect(secondInstance.existing).toBeUndefined();
  });

  it('propagates imageApi, videoApi, and modelsUrl via presetConnectionRuntime for magpie', () => {
    const preset = BUNDLED_CATALOG.presets!.find((p) => p.id === 'magpie')!;
    const piRuntime = presetConnectionRuntime(preset, 'pi', []);
    expect(piRuntime).toMatchObject({
      catalogPresetId: 'magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      modelsUrl: 'http://127.0.0.1:3425/v1/models?kind=all',
      wireProtocol: 'openai-chat',
      imageApi: 'openai-images',
      videoApi: 'openai-videos',
    });
    expect(
      isMagpieProviderConfig({
        id: 'magpie-be106f7f',
        name: 'Magpie',
        runtimes: { pi: piRuntime },
      }),
    ).toBe(true);
  });
});
