import { describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { supportsMediaCapability } from '../mediaCapabilities.js';
import {
  configureProviderMediaRuntime,
  listProviderMediaModels,
  listReadyProviderMediaModels,
  resolveProviderMediaModel,
  resolveProviderVideoConnection,
} from '../providerMediaRuntime.js';

const visible = {
  id: 'openai/gpt-image-2.5-sunburst',
  name: 'GPT Image 2.5 Sunburst',
  providerId: 'openai',
  mode: 'image_generation' as const,
  modalities: { input: ['text', 'image'], output: ['image'] },
};

const hidden = {
  id: 'openai/gpt-image-2',
  name: 'GPT Image 2',
  providerId: 'openai',
  mode: 'image_generation' as const,
  modalities: { input: ['text', 'image'], output: ['image'] },
};

describe('provider media runtime display switch', () => {
  it('passes a selected video runtime to the configured connection resolver', async () => {
    const connection = { baseUrl: 'https://pi.example.invalid/v1', headers: {}, revision: 'pi-1', assertCurrent: vi.fn() };
    const resolveVideoConnection = vi.fn((_provider: string, _model: string, agent?: string) => agent === 'pi' ? connection : null);
    configureProviderMediaRuntime({ listModels: () => [], resolveVideoConnection,
      invoke: async () => ({ buffer: Buffer.alloc(0), mimeType: 'video/mp4' }) });
    expect(await resolveProviderVideoConnection('relay', 'video-model', 'pi')).toBe(connection);
    expect(resolveVideoConnection).toHaveBeenCalledExactlyOnceWith('relay', 'video-model', 'pi');
  });

  it('passes the requested capability to image and video source discovery', () => {
    const listModels = vi.fn(() => [visible]);
    const listVideoModels = vi.fn(() => []);
    configureProviderMediaRuntime({ listModels, listVideoModels,
      invoke: async () => ({ buffer: Buffer.alloc(0), mimeType: 'image/png' }) });
    expect(resolveProviderMediaModel(visible.providerId, visible.id, 'image.edit')).toEqual(visible);
    expect(listModels).toHaveBeenCalledExactlyOnceWith(['image.edit']);
    expect(listVideoModels).toHaveBeenCalledExactlyOnceWith(['image.edit']);
  });

  it('Art listModels hides display-off models; settings readiness still sees them', () => {
    configureProviderMediaRuntime({
      listModels: () => [visible],
      listExecutableModels: () => [visible, hidden],
      listVideoModels: () => [],
      listExecutableVideoModels: () => [],
      invoke: async () => ({ buffer: Buffer.alloc(0), mimeType: 'image/png' }),
    });
    expect(listProviderMediaModels().map((model) => model.id)).toEqual([visible.id]);
    expect(listReadyProviderMediaModels().map((model) => model.id)).toEqual([
      visible.id,
      hidden.id,
    ]);
  });
  it('Core discovers only video protocols it can execute, and distinguishes text-only from image input', () => {
    const video = { ...visible, id: 'private-video', mode: 'video_generation' as const, videoProtocol: 'xai-videos' as const, modalities: { input: ['text'], output: ['video'] } };
    const legacy = { ...video, id: 'legacy-video', videoProtocol: undefined };
    configureProviderMediaRuntime({ listModels: () => [visible], listVideoModels: () => [video, legacy], invoke: async () => ({ buffer: Buffer.alloc(0), mimeType: 'image/png' }) });
    expect(listProviderMediaModels().map(model => model.id)).toEqual([visible.id, video.id]);
    expect(resolveProviderMediaModel(video.providerId, video.id, 'video.generate')).toEqual(video);
    expect(resolveProviderMediaModel(video.providerId, video.id, 'video.image_to_video')).toBeNull();
  });

  it('projects bundled Gemini image models with image.generate and image.edit capabilities', () => {
    const openRouterPreset = BUNDLED_CATALOG.presets!.find((preset) => preset.id === 'openrouter')!;
    const openRouterProvider = buildUserProvider(
      {
        id: 'openrouter-media-check',
        name: 'OpenRouter',
        runtimes: {
          codex: { ...openRouterPreset.runtimes.codex!, catalogPresetId: openRouterPreset.id },
        },
      },
      { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry },
    );
    for (const id of ['google/gemini-nano-banana-2.1', 'google/gemini-3-pro-image']) {
      const model = openRouterProvider.imageModels!.find((candidate) => candidate.id === id);
      expect(model).toBeDefined();
      expect(supportsMediaCapability(model?.modalities, 'image.generate')).toBe(true);
      expect(supportsMediaCapability(model?.modalities, 'image.edit')).toBe(true);
    }

    const googlePreset = BUNDLED_CATALOG.presets!.find((preset) => preset.id === 'google-gemini-api')!;
    const googleProvider = buildUserProvider(
      {
        id: 'google-media-check',
        name: 'Google',
        runtimes: {
          pi: { ...googlePreset.runtimes.pi!, catalogPresetId: googlePreset.id },
        },
      },
      { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry },
    );
    const flashLite = googleProvider.imageModels!.find(
      (candidate) => candidate.id === 'gemini-3.1-flash-lite-image',
    );
    expect(flashLite).toBeDefined();
    expect(supportsMediaCapability(flashLite?.modalities, 'image.generate')).toBe(true);
    expect(supportsMediaCapability(flashLite?.modalities, 'image.edit')).toBe(true);
  });

});
