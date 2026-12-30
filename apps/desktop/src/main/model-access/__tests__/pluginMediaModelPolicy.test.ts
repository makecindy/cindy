import { describe, expect, it, vi } from 'vitest';

import { pluginMediaModelAllowed, type PluginMediaGatewayModel } from '../pluginMediaModelPolicy.js';

const models: PluginMediaGatewayModel[] = [
  { id: 'image-a', mode: 'image_generation', availability: 'available', modalities: { input: ['text'], output: ['image'] } },
  { id: 'image-edit-a', mode: 'image_generation', availability: 'available', modalities: { input: ['text', 'image'], output: ['image'] } },
  { id: 'video-a', mode: 'video_generation', availability: 'available', defaultEnabled: false,
    modalities: { input: ['text'], output: ['video'] } },
  { id: 'vendor/speech-a', mode: 'audio_speech', availability: 'available' },
  { id: 'listen-a', mode: 'audio_transcription', availability: 'requires_payment' },
];

describe('plugin media model policy', () => {
  it('allows visible gateway image and video models only for their own kind and capability', () => {
    const isVisible = vi.fn(() => true);
    const sources = { models, overrides: {}, isVisible };
    expect(pluginMediaModelAllowed(sources, 'image-a', 'image.generate')).toBe(true);
    expect(pluginMediaModelAllowed(sources, 'image-a', 'image.edit')).toBe(false);
    expect(pluginMediaModelAllowed(sources, 'image-edit-a', 'image.generate')).toBe(true);
    expect(pluginMediaModelAllowed(sources, 'image-edit-a', 'image.edit')).toBe(true);
    expect(isVisible).toHaveBeenLastCalledWith('image-edit-a', undefined, 'image');
    expect(pluginMediaModelAllowed(sources, 'video-a', 'video.poll')).toBe(true);
    expect(isVisible).toHaveBeenLastCalledWith('video-a', false, 'video');
    expect(pluginMediaModelAllowed(sources, 'image-a', 'video.generate')).toBe(false);
    expect(pluginMediaModelAllowed(sources, 'video-a', 'image.edit')).toBe(false);
    expect(pluginMediaModelAllowed(sources, 'vendor/speech-a', 'image.generate')).toBe(false);
    expect(pluginMediaModelAllowed(sources, 'vendor/speech-a', 'image.edit')).toBe(false);
    expect(pluginMediaModelAllowed({ ...sources, isVisible: () => false }, 'image-a', 'image.generate')).toBe(false);
    expect(pluginMediaModelAllowed({ ...sources, isVisible: () => false }, 'image-edit-a', 'image.edit')).toBe(false);
    expect(pluginMediaModelAllowed({ ...sources, overrides: { disabledModels: { 'xd:image-edit-a': true } } },
      'image-edit-a', 'image.edit')).toBe(false);
  });

  it('allows only available, enabled audio models of the matching mode', () => {
    const sources = { models, overrides: {}, isVisible: () => true };
    expect(pluginMediaModelAllowed(sources, 'vendor/speech-a', 'audio.speech')).toBe(true);
    expect(pluginMediaModelAllowed(sources, 'vendor/speech-a', 'audio.transcribe')).toBe(false);
    expect(pluginMediaModelAllowed(sources, 'listen-a', 'audio.transcribe')).toBe(false);
    expect(pluginMediaModelAllowed({ ...sources, overrides: { disabledModels: { 'xd:speech-a': true } } },
      'vendor/speech-a', 'audio.speech')).toBe(false);
  });

  it('refuses every model while the gateway provider is turned off', () => {
    const sources = { models, overrides: { disabledProviders: { xd: true } }, isVisible: () => true };
    expect(pluginMediaModelAllowed(sources, 'image-a', 'image.generate')).toBe(false);
    expect(pluginMediaModelAllowed(sources, 'image-edit-a', 'image.edit')).toBe(false);
    expect(pluginMediaModelAllowed(sources, 'vendor/speech-a', 'audio.speech')).toBe(false);
  });
});
